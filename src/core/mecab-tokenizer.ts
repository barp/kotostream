import type { Token, VocabEntry, WordStatus } from '../types';
import { deconjugate } from './deconjugator';
import { hasLocalExact, lookupLocal, PARTICLE_SET } from './dictionary';
import { mergeMweTokens } from './mwe';
import {
  buildReadingIndex,
  containsKanji,
  enumerateParticleChains,
  EXPRESSION_PARTICLES,
  findVocabEntry,
  isJapaneseWord,
} from './tokenizer';

export interface KuromojiMorpheme {
  surface_form: string;
  word_type?: string;
  pos: string;
  pos_detail_1: string;
  pos_detail_2?: string;
  conjugated_type?: string;
  conjugated_form?: string;
  basic_form: string;
  reading?: string;
  pronunciation?: string;
}

/**
 * Converts Katakana readings from MeCab/IPADIC into Hiragana for clean furigana display.
 */
export function katakanaToHiragana(str: string): string {
  return str.replace(/[\u30A1-\u30F6]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0x60));
}

function hiraganaToKatakana(str: string): string {
  return str.replace(/[\u3041-\u3096]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) + 0x60));
}

const TE_CONNECTORS = new Set(['て', 'で', 'ちゃ', 'じゃ', 'ば']);
const SEPARATE_COPULA_SURFACES = new Set(['だ', 'です', 'だろ', 'だろう', 'でしょ', 'でしょう', 'なら']);
const NON_WORD_KANA_REGEX = /^[ぁぃぅぇぉっゃゅょァィゥェォッャュョー〜～]+$/;

const LEADING_SMALL_KANA_REGEX = /^[ゃゅょぁぃぅぇぉゎっャュョァィゥェォヮッー]/;
const PURE_ELONGATION_REGEX = /^[ぁぃぅぇぉっァィゥェォッー]+$/;
const ENDS_WITH_KANA_REGEX = /[\u3041-\u3096\u30A1-\u30FAー]$/;
const PURE_HIRAGANA_REGEX = /^[\u3041-\u3096ー]+$/;
const PURE_KATAKANA_REGEX = /^[\u30A1-\u30FAー]+$/;
const SMALL_KANA_CHAR_REGEX = /[ゃゅょぁぃぅぇぉゎっャュョァィゥェォヮッー]/;

/**
 * Counts Japanese morae in a pure kana string (treating base kana + small yōon ゃゅょぁぃぅぇぉゎ as 1 mora).
 */
function countKanaMorae(kana: string): number {
  let morae = 0;
  for (let i = 0; i < kana.length; i++) {
    const ch = kana[i];
    if (/[ゃゅょぁぃぅぇぉゎャュョァィゥェォヮ]/.test(ch) && i > 0) continue;
    morae++;
  }
  return morae;
}

/**
 * Matches a reduplicated ABAB kana onomatopoeia/mimetic prefix (e.g. わしゃわしゃ, ぷにぷに, きゃっきゃっ, もふもふ).
 * Requires a 2-4 char pure-hiragana or pure-katakana unit with 2-3 morae that does not start with small kana/ん/ー.
 */
function matchReduplicatedKanaPrefix(text: string): { head: string; unit: string } | null {
  if (text.length < 4) return null;
  const maxUnitLen = Math.min(4, Math.floor(text.length / 2));
  for (let unitLen = maxUnitLen; unitLen >= 2; unitLen--) {
    const unit = text.slice(0, unitLen);
    if (!text.startsWith(unit + unit)) continue;
    if (!PURE_HIRAGANA_REGEX.test(unit) && !PURE_KATAKANA_REGEX.test(unit)) continue;
    if (/^[ゃゅょぁぃぅぇぉゎっんャュョァィゥェォヮッンー]/.test(unit)) continue;
    // Reject trivial 1-mora/identical-char repeats like つつつつ or ああああ
    const uniqueChars = new Set(unit);
    if (uniqueChars.size < 2) continue;
    const morae = countKanaMorae(unit);
    if (morae < 2 || morae > 3) continue;
    return { head: unit + unit, unit };
  }
  return null;
}

function isUnknownMorpheme(m: KuromojiMorpheme): boolean {
  return m.word_type === 'UNKNOWN' || m.basic_form === '*';
}

function makeSyntheticKanaMorpheme(
  surface: string,
  pos: '副詞' | '名詞' = '副詞',
  posDetail1 = '一般'
): KuromojiMorpheme {
  const kata = hiraganaToKatakana(surface);
  return {
    surface_form: surface,
    word_type: 'KNOWN',
    pos,
    pos_detail_1: posDetail1,
    pos_detail_2: '*',
    conjugated_type: '*',
    conjugated_form: '*',
    basic_form: surface,
    reading: kata,
    pronunciation: kata,
  };
}

const STRONG_TAIL_VERB_PREFIX_RE =
  /^(?:でき|出来|する|して|した|しな|しま|しよ|され|させ|なる|なっ|なり|なら|いる|いて|いた|てる|てた|てい|みたい|っぽい|だっ|です|でし|だろ|でしょ)/;
const PARTICLE_TAIL_PREFIX_RE = /^(?:と|に|の|な|で|を|が|は|も|ね|よ|か|だ)/;
const MIMETIC_STEM_END_RE = /[んっーンッ]$/;

const FALLBACK_TAIL_PATTERNS: Array<{
  pattern: string;
  morphemes: KuromojiMorpheme[];
}> = [
  { pattern: 'できる', morphemes: [{ surface_form: 'できる', word_type: 'KNOWN', pos: '動詞', pos_detail_1: '自立', conjugated_type: '一段', conjugated_form: '基本形', basic_form: 'できる', reading: 'デキル', pronunciation: 'デキル' }] },
  { pattern: 'できた', morphemes: [{ surface_form: 'でき', word_type: 'KNOWN', pos: '動詞', pos_detail_1: '自立', conjugated_type: '一段', conjugated_form: '連用形', basic_form: 'できる', reading: 'デキ', pronunciation: 'デキ' }, { surface_form: 'た', word_type: 'KNOWN', pos: '助動詞', pos_detail_1: '*', conjugated_type: '特殊・タ', conjugated_form: '基本形', basic_form: 'た', reading: 'タ', pronunciation: 'タ' }] },
  { pattern: 'できない', morphemes: [{ surface_form: 'でき', word_type: 'KNOWN', pos: '動詞', pos_detail_1: '自立', conjugated_type: '一段', conjugated_form: '未然形', basic_form: 'できる', reading: 'デキ', pronunciation: 'デキ' }, { surface_form: 'ない', word_type: 'KNOWN', pos: '助動詞', pos_detail_1: '*', conjugated_type: '特殊・ナイ', conjugated_form: '基本形', basic_form: 'ない', reading: 'ナイ', pronunciation: 'ナイ' }] },
  { pattern: 'されてる', morphemes: [{ surface_form: 'さ', word_type: 'KNOWN', pos: '動詞', pos_detail_1: '自立', conjugated_type: 'サ変・スル', conjugated_form: '未然レル接続', basic_form: 'する', reading: 'サ', pronunciation: 'サ' }, { surface_form: 'れ', word_type: 'KNOWN', pos: '動詞', pos_detail_1: '接尾', conjugated_type: '一段', conjugated_form: '連用形', basic_form: 'れる', reading: 'レ', pronunciation: 'レ' }, { surface_form: 'てる', word_type: 'KNOWN', pos: '動詞', pos_detail_1: '非自立', conjugated_type: '一段', conjugated_form: '基本形', basic_form: 'てる', reading: 'テル', pronunciation: 'テル' }] },
  { pattern: 'された', morphemes: [{ surface_form: 'さ', word_type: 'KNOWN', pos: '動詞', pos_detail_1: '自立', conjugated_type: 'サ変・スル', conjugated_form: '未然レル接続', basic_form: 'する', reading: 'サ', pronunciation: 'サ' }, { surface_form: 'れ', word_type: 'KNOWN', pos: '動詞', pos_detail_1: '接尾', conjugated_type: '一段', conjugated_form: '連用形', basic_form: 'れる', reading: 'レ', pronunciation: 'レ' }, { surface_form: 'た', word_type: 'KNOWN', pos: '助動詞', pos_detail_1: '*', conjugated_type: '特殊・タ', conjugated_form: '基本形', basic_form: 'た', reading: 'タ', pronunciation: 'タ' }] },
  { pattern: 'してる', morphemes: [{ surface_form: 'し', word_type: 'KNOWN', pos: '動詞', pos_detail_1: '自立', conjugated_type: 'サ変・スル', conjugated_form: '連用形', basic_form: 'する', reading: 'シ', pronunciation: 'シ' }, { surface_form: 'てる', word_type: 'KNOWN', pos: '動詞', pos_detail_1: '非自立', conjugated_type: '一段', conjugated_form: '基本形', basic_form: 'てる', reading: 'テル', pronunciation: 'テル' }] },
  { pattern: 'してた', morphemes: [{ surface_form: 'し', word_type: 'KNOWN', pos: '動詞', pos_detail_1: '自立', conjugated_type: 'サ変・スル', conjugated_form: '連用形', basic_form: 'する', reading: 'シ', pronunciation: 'シ' }, { surface_form: 'て', word_type: 'KNOWN', pos: '動詞', pos_detail_1: '非自立', conjugated_type: '一段', conjugated_form: '連用形', basic_form: 'てる', reading: 'テ', pronunciation: 'テ' }, { surface_form: 'た', word_type: 'KNOWN', pos: '助動詞', pos_detail_1: '*', conjugated_type: '特殊・タ', conjugated_form: '基本形', basic_form: 'た', reading: 'タ', pronunciation: 'タ' }] },
  { pattern: 'したい', morphemes: [{ surface_form: 'し', word_type: 'KNOWN', pos: '動詞', pos_detail_1: '自立', conjugated_type: 'サ変・スル', conjugated_form: '連用形', basic_form: 'する', reading: 'シ', pronunciation: 'シ' }, { surface_form: 'たい', word_type: 'KNOWN', pos: '助動詞', pos_detail_1: '*', conjugated_type: '特殊・タイ', conjugated_form: '基本形', basic_form: 'たい', reading: 'タイ', pronunciation: 'タイ' }] },
  { pattern: 'する', morphemes: [{ surface_form: 'する', word_type: 'KNOWN', pos: '動詞', pos_detail_1: '自立', conjugated_type: 'サ変・スル', conjugated_form: '基本形', basic_form: 'する', reading: 'スル', pronunciation: 'スル' }] },
  { pattern: 'した', morphemes: [{ surface_form: 'し', word_type: 'KNOWN', pos: '動詞', pos_detail_1: '自立', conjugated_type: 'サ変・スル', conjugated_form: '連用形', basic_form: 'する', reading: 'シ', pronunciation: 'シ' }, { surface_form: 'た', word_type: 'KNOWN', pos: '助動詞', pos_detail_1: '*', conjugated_type: '特殊・タ', conjugated_form: '基本形', basic_form: 'た', reading: 'タ', pronunciation: 'タ' }] },
  { pattern: 'して', morphemes: [{ surface_form: 'し', word_type: 'KNOWN', pos: '動詞', pos_detail_1: '自立', conjugated_type: 'サ変・スル', conjugated_form: '連用形', basic_form: 'する', reading: 'シ', pronunciation: 'シ' }, { surface_form: 'て', word_type: 'KNOWN', pos: '助詞', pos_detail_1: '接続助詞', basic_form: 'て', reading: 'テ', pronunciation: 'テ' }] },
];

function splitUnresolvedKanaSpan(
  span: string,
  retokenize?: (text: string) => KuromojiMorpheme[],
  depth = 0
): KuromojiMorpheme[] {
  const trimmed = span;
  if (!trimmed || depth > 3) {
    return trimmed ? [makeSyntheticKanaMorpheme(trimmed, '名詞')] : [];
  }

  const tokenizeTail = (tail: string): KuromojiMorpheme[] => {
    if (!tail) return [];
    if (retokenize) {
      return repairMeCabMorphemesInternal(retokenize(tail), retokenize, depth + 1);
    }
    for (const fb of FALLBACK_TAIL_PATTERNS) {
      if (tail === fb.pattern) return fb.morphemes.map((m) => ({ ...m }));
      if (tail.startsWith(fb.pattern)) {
        const rest = tail.slice(fb.pattern.length);
        return [...fb.morphemes.map((m) => ({ ...m })), makeSyntheticKanaMorpheme(rest, '名詞')];
      }
    }
    return [makeSyntheticKanaMorpheme(tail, '名詞')];
  };

  // 1. Reduplicated ABAB kana prefix (e.g. わしゃわしゃできる -> わしゃわしゃ + retokenize("できる"))
  const abab = matchReduplicatedKanaPrefix(trimmed);
  if (abab) {
    const tail = trimmed.slice(abab.head.length);
    const headMorph = makeSyntheticKanaMorpheme(abab.head, '副詞');
    if (!tail) return [headMorph];
    return [headMorph, ...tokenizeTail(tail)];
  }

  // 2. Non-reduplicated UNKNOWN kana blob that swallowed a known verb/particle tail
  //    (e.g. きゅんとする -> きゅん + と + する, びゅんと -> びゅん + と, ほにゃららできる -> ほにゃらら + できる)
  if (retokenize && trimmed.length >= 3) {
    const validStartPos = new Set(['動詞', '助詞', '助動詞', '形容詞', '形容動詞', '名詞']);
    for (let k = 2; k < trimmed.length; k++) {
      if (SMALL_KANA_CHAR_REGEX.test(trimmed[k])) continue;
      const head = trimmed.slice(0, k);
      const tail = trimmed.slice(k);

      const isStrongVerbStart = STRONG_TAIL_VERB_PREFIX_RE.test(tail);
      const isParticleStart =
        PARTICLE_TAIL_PREFIX_RE.test(tail) &&
        (MIMETIC_STEM_END_RE.test(head) || (head.length >= 3 && (tail.length === 1 || STRONG_TAIL_VERB_PREFIX_RE.test(tail.slice(1)))));

      if (!isStrongVerbStart && !isParticleStart) continue;

      const headPos = MIMETIC_STEM_END_RE.test(head) ? '副詞' : '名詞';
      // Avoid tokenizing a lone 1-char particle in isolation (IPADIC tags standalone と as フィラー, は as 歯, etc.)
      if (tail.length === 1 && isParticleStart) {
        const tailKata = hiraganaToKatakana(tail);
        return [
          makeSyntheticKanaMorpheme(head, headPos),
          {
            surface_form: tail,
            word_type: 'KNOWN',
            pos: tail === 'だ' ? '助動詞' : '助詞',
            pos_detail_1: '格助詞',
            pos_detail_2: '*',
            conjugated_type: '*',
            conjugated_form: '*',
            basic_form: tail,
            reading: tailKata,
            pronunciation: tailKata,
          },
        ];
      }

      const tailMorphs = retokenize(tail);
      if (
        tailMorphs.length > 0 &&
        tailMorphs.every((m) => !isUnknownMorpheme(m)) &&
        validStartPos.has(tailMorphs[0].pos)
      ) {
        return [makeSyntheticKanaMorpheme(head, headPos), ...tailMorphs];
      }
    }
  } else if (!retokenize) {
    for (const fb of FALLBACK_TAIL_PATTERNS) {
      const idx = trimmed.indexOf(fb.pattern, 2);
      if (idx >= 2 && !SMALL_KANA_CHAR_REGEX.test(trimmed[idx])) {
        const head = trimmed.slice(0, idx);
        const tail = trimmed.slice(idx);
        return [makeSyntheticKanaMorpheme(head, '名詞'), ...tokenizeTail(tail)];
      }
    }
  }

  return [makeSyntheticKanaMorpheme(trimmed, MIMETIC_STEM_END_RE.test(trimmed) ? '副詞' : '名詞')];
}

function isMidVerbConjugationFollower(
  prev: KuromojiMorpheme | undefined,
  cur: KuromojiMorpheme
): boolean {
  if (!prev) return false;
  const prevIsInflecting =
    (prev.pos === '動詞' && (prev.pos_detail_1 === '自立' || prev.pos_detail_1 === '非自立' || prev.pos_detail_1 === '接尾')) ||
    (prev.pos === '形容詞' && prev.pos_detail_1 === '自立');
  if (!prevIsInflecting) return false;
  return (
    cur.pos === '助動詞' ||
    (cur.pos === '助詞' && cur.pos_detail_1 === '接続助詞' && TE_CONNECTORS.has(cur.surface_form)) ||
    (cur.pos === '動詞' && (cur.pos_detail_1 === '非自立' || cur.pos_detail_1 === '接尾'))
  );
}

function repairMeCabMorphemesInternal(
  morphemes: KuromojiMorpheme[],
  retokenize?: (text: string) => KuromojiMorpheme[],
  depth = 0
): KuromojiMorpheme[] {
  if (morphemes.length === 0 || depth > 3) return morphemes;

  // Pass 1: Repair illegal splits where a morpheme starts with a small kana / prolonged mark
  // (e.g. わし + ゃわしゃできる, き + ゅんとする, き + ゃっきゃっしてる, にゃ + ー, やった + ぁ)
  const pass1: Array<{ m: KuromojiMorpheme; unresolvedSpan?: boolean }> = [];
  for (let i = 0; i < morphemes.length; i++) {
    const cur = morphemes[i];
    const prevSlot = pass1[pass1.length - 1];

    if (
      prevSlot &&
      LEADING_SMALL_KANA_REGEX.test(cur.surface_form) &&
      ENDS_WITH_KANA_REGEX.test(prevSlot.m.surface_form)
    ) {
      // Case 1a: Pure trailing vocal elongation (e.g. やった + ぁ, うわ + ぁぁぁ, にゃ + ー)
      if (PURE_ELONGATION_REGEX.test(cur.surface_form) && !prevSlot.unresolvedSpan) {
        const combinedSurface = prevSlot.m.surface_form + cur.surface_form;
        const combinedReading =
          (prevSlot.m.reading && prevSlot.m.reading !== '*'
            ? prevSlot.m.reading
            : hiraganaToKatakana(prevSlot.m.surface_form)) + hiraganaToKatakana(cur.surface_form);
        const keepPrevGrammar =
          prevSlot.m.pos === '助動詞' ||
          prevSlot.m.pos === '動詞' ||
          prevSlot.m.pos === '形容詞' ||
          prevSlot.m.pos === '感動詞';
        prevSlot.m = {
          ...prevSlot.m,
          surface_form: combinedSurface,
          word_type: 'KNOWN',
          basic_form: keepPrevGrammar && prevSlot.m.basic_form !== '*' ? prevSlot.m.basic_form : combinedSurface,
          reading: combinedReading,
          pronunciation: combinedReading,
        };
        continue;
      }

      // Case 1b: Broken yōon / corrupted kana span (e.g. わし + ゃわしゃできる -> わしゃわしゃできる)
      const combinedSurface = prevSlot.m.surface_form + cur.surface_form;
      prevSlot.m = makeSyntheticKanaMorpheme(combinedSurface, '名詞');
      prevSlot.unresolvedSpan = true;
      continue;
    }

    const isGreedyUnknownKana =
      isUnknownMorpheme(cur) &&
      cur.surface_form.length >= 3 &&
      (PURE_HIRAGANA_REGEX.test(cur.surface_form) || PURE_KATAKANA_REGEX.test(cur.surface_form));

    pass1.push({ m: cur, unresolvedSpan: isGreedyUnknownKana });
  }

  // Pass 2: Split unresolved/greedy UNKNOWN kana spans (ABAB onomatopoeia & swallowed verb/particle tails)
  const pass2: KuromojiMorpheme[] = [];
  for (const slot of pass1) {
    if (slot.unresolvedSpan) {
      pass2.push(...splitUnresolvedKanaSpan(slot.m.surface_form, retokenize, depth));
    } else {
      pass2.push(slot.m);
    }
  }

  // Pass 3: Reconstruct shredded ABAB onomatopoeia split across multiple short morphemes
  // (e.g. も|ふも|ふ|できる -> もふもふ|できる, わ|ちゃわ|ちゃ|し|てる -> わちゃわちゃ|し|てる,
  //  ふ|に|ふ|に|し|てる -> ふにふに|し|てる, ぽ|よ|ぽ|よし|てる -> ぽよぽよ|し|てる)
  const pass3: KuromojiMorpheme[] = [];
  for (let i = 0; i < pass2.length; i++) {
    const cur = pass2[i];
    const prevEmitted = pass3[pass3.length - 1];

    if (
      !isMidVerbConjugationFollower(prevEmitted, cur) &&
      (PURE_HIRAGANA_REGEX.test(cur.surface_form) || PURE_KATAKANA_REGEX.test(cur.surface_form))
    ) {
      const isKata = PURE_KATAKANA_REGEX.test(cur.surface_form);
      const scriptRe = isKata ? PURE_KATAKANA_REGEX : PURE_HIRAGANA_REGEX;

      let joined = '';
      let endIdx = i;
      while (endIdx < pass2.length && joined.length < 10 && scriptRe.test(pass2[endIdx].surface_form)) {
        joined += pass2[endIdx].surface_form;
        endIdx++;
      }

      const abab = matchReduplicatedKanaPrefix(joined);
      if (abab && cur.surface_form.length < abab.head.length) {
        // Find which morphemes overlap `abab.head`
        let coveredLen = 0;
        let coverEnd = i;
        while (coverEnd < endIdx && coveredLen < abab.head.length) {
          coveredLen += pass2[coverEnd].surface_form.length;
          coverEnd++;
        }

        const coveredMorphs = pass2.slice(i, coverEnd);
        const isShredded =
          coveredMorphs.length >= 2 &&
          coveredMorphs.some(
            (m) =>
              m.surface_form.length === 1 ||
              m.pos_detail_1 === '非自立' ||
              m.pos_detail_1 === '接尾' ||
              isUnknownMorpheme(m) ||
              m.surface_form !== abab.unit
          );

        if (isShredded) {
          const leftover = joined.slice(abab.head.length, coveredLen);
          const nextAfterCover = pass2[coverEnd];

          if (!leftover) {
            // Clean boundary right after ABAB! Check follower compatibility (or end/punct).
            const followerOk =
              !nextAfterCover ||
              nextAfterCover.pos === '記号' ||
              nextAfterCover.pos === '動詞' ||
              nextAfterCover.pos === '助詞' ||
              nextAfterCover.pos === '助動詞' ||
              nextAfterCover.pos === '形容詞' ||
              nextAfterCover.pos === '形容動詞' ||
              nextAfterCover.pos === '名詞';
            if (followerOk) {
              pass3.push(makeSyntheticKanaMorpheme(abab.head, '副詞'));
              i = coverEnd - 1;
              continue;
            }
          } else if (retokenize) {
            // e.g. ぽ|よ|ぽ|よし|てる -> leftover = "し", nextAfterCover = "てる" -> retokenize("してる")
            const tailText =
              leftover +
              (nextAfterCover && scriptRe.test(nextAfterCover.surface_form) ? nextAfterCover.surface_form : '');
            const consumeNext = Boolean(nextAfterCover && scriptRe.test(nextAfterCover.surface_form));
            if (STRONG_TAIL_VERB_PREFIX_RE.test(tailText) || PARTICLE_TAIL_PREFIX_RE.test(tailText)) {
              const tailMorphs = retokenize(tailText);
              if (tailMorphs.length > 0 && tailMorphs.every((m) => !isUnknownMorpheme(m))) {
                pass3.push(makeSyntheticKanaMorpheme(abab.head, '副詞'));
                pass3.push(...tailMorphs);
                i = consumeNext ? coverEnd : coverEnd - 1;
                continue;
              }
            }
          }
        }
      }
    }

    pass3.push(cur);
  }

  return pass3;
}

/**
 * Repairs systematic IPADIC/Kuromoji tokenization glitches on modern spoken Japanese:
 * 1. Illegal splits starting with a small kana / prolonged mark (e.g. わし|ゃわしゃできる -> わしゃわしゃ|できる, き|ゅんとする -> きゅん|と|する).
 * 2. Greedy UNKNOWN hiragana blobs swallowing trailing verbs/particles (e.g. ぷにぷにしてる -> ぷにぷに|し|てる).
 * 3. Shredded ABAB onomatopoeia split across 1-mora morphemes (e.g. も|ふも|ふ|できる -> もふもふ|できる).
 */
export function repairMeCabMorphemes(
  morphemes: KuromojiMorpheme[],
  retokenize?: (text: string) => KuromojiMorpheme[]
): KuromojiMorpheme[] {
  return repairMeCabMorphemesInternal(morphemes, retokenize, 0);
}

/**
 * Merges raw MeCab / Kuromoji IPADIC morphemes into natural Japanese immersion tokens
 * with accurate verb/adjective conjugation chains, base forms, furigana readings,
 * and dictionary-verified compound merging.
 */
export function buildTokensFromMorphemes(
  rawMorphemes: KuromojiMorpheme[],
  vocabMap: Record<string, VocabEntry> = {},
  readingCache: Record<string, string> = {},
  verifiedCompounds: ReadonlySet<string> = new Set()
): Token[] {
  const morphemes = repairMeCabMorphemes(rawMorphemes);
  const readingIndex = buildReadingIndex(vocabMap);

  const isVerifiedCompound = (word: string): boolean => {
    if (
      verifiedCompounds.has(word) ||
      hasLocalExact(word) ||
      Boolean(vocabMap[word]) ||
      Boolean(readingCache[word])
    ) {
      return true;
    }
    for (const base of deconjugate(word)) {
      if (
        base !== word &&
        (verifiedCompounds.has(base) || hasLocalExact(base) || Boolean(vocabMap[base]))
      ) {
        return true;
      }
    }
    return false;
  };

  /**
   * Longest-first particle chains (3-4 words, 2+ particle links): full JMdict
   * proverbs/idioms such as 藪+を+つついて+蛇+を+出す -> 藪をつついて蛇を出す,
   * 目+に+角+を+立てる -> 目に角を立てる, 蛙+の+面+に+水 -> 蛙の面に水.
   * Only merges when the exact expression is verified.
   */
  const tryChainMerge = (
    start: number
  ): {
    end: number;
    surface: string;
    baseForm: string;
    reading: string;
    pos: string;
    posDetail1: string;
    conjugatedType?: string;
  } | null => {
    const first = units[start];
    if (!first?.isWord || PARTICLE_SET.has(first.surface)) return null;

    const isUnitChainWord = (u: { surface: string; isWord: boolean }): boolean =>
      u.isWord && !PARTICLE_SET.has(u.surface);

    for (const end of enumerateParticleChains(units, start, isUnitChainWord)) {
      const parts = units.slice(start, end + 1);
      const surface = parts.map((u) => u.surface).join('');
      if (surface.length < 4 || surface.length > 12) continue;
      const lastUnit = units[end];
      const withLastBase = units.slice(start, end).map((u) => u.surface).join('') + lastUnit.baseForm;
      const matchedBase = isVerifiedCompound(withLastBase);
      const matchedSurface = matchedBase || isVerifiedCompound(surface);
      if (!matchedSurface) continue;
      const resolvedBase = matchedBase ? withLastBase : surface;
      return {
        end,
        surface,
        baseForm: resolvedBase,
        reading:
          readingCache[surface] ||
          (surface === resolvedBase ? readingCache[resolvedBase] : undefined) ||
          parts.map((u) => u.reading).join(''),
        pos: lastUnit.pos,
        posDetail1: lastUnit.posDetail1,
        conjugatedType: lastUnit.conjugatedType,
      };
    }
    return null;
  };

  interface MergedUnit {
    surface: string;
    baseForm: string;
    reading: string;
    pos: string;
    posDetail1: string;
    conjugatedType?: string;
    isWord: boolean;
  }

  const units: MergedUnit[] = [];

  for (let i = 0; i < morphemes.length; i++) {
    const m = morphemes[i];
    const surface = m.surface_form;
    const reading = m.reading && m.reading !== '*' ? katakanaToHiragana(m.reading) : surface;
    const basic = m.basic_form && m.basic_form !== '*' ? m.basic_form : surface;

    // 1. Verb or i-adjective head -> absorb conjugation chain
    if (
      (m.pos === '動詞' && m.pos_detail_1 === '自立') ||
      (m.pos === '形容詞' && m.pos_detail_1 === '自立')
    ) {
      let combinedSurface = surface;
      let combinedReading = reading;
      let lastForm = m.conjugated_form ?? '';
      let lastSurface = surface;

      while (i + 1 < morphemes.length) {
        const next = morphemes[i + 1];
        const nextRead =
          next.reading && next.reading !== '*' ? katakanaToHiragana(next.reading) : next.surface_form;
        const nextBasic = next.basic_form && next.basic_form !== '*' ? next.basic_form : next.surface_form;

        // Auxiliary verbs (た, だ, たら, ない, ねえ, ます, う, よう, たい, ぬ, ん)
        // Do NOT attach sentence-final copulas (だろ/でしょ/です/だ after 基本形) onto a finished verb,
        // and do NOT attach ざる when it starts the grammar pattern ざるを得ない.
        const isSentenceCopula =
          SEPARATE_COPULA_SURFACES.has(next.surface_form) &&
          !(next.surface_form === 'だ' && lastForm !== '基本形' && !lastSurface.endsWith('ば'));
        const isZaruWoEnai =
          next.surface_form === 'ざる' && morphemes[i + 2]?.surface_form === 'を';
        const isAuxiliary = next.pos === '助動詞' && !isSentenceCopula && !isZaruWoEnai;

        // Verb suffixes & non-independent verbs (られ, れ, させ, せ, ちまお, ちゃっ, いる, てる, しまう, おく)
        const isAttachedVerb =
          next.pos === '動詞' &&
          (next.pos_detail_1 === '接尾' || next.pos_detail_1 === '非自立') &&
          !lastSurface.endsWith('ば');

        // Only attach negative non-independent adjectives (ない / ねえ), NOT いい / ほしい!
        const isAttachedNegAdj =
          next.pos === '形容詞' &&
          next.pos_detail_1 === '非自立' &&
          (nextBasic === 'ない' || next.surface_form === 'ねえ' || next.surface_form === 'ねぇ') &&
          !lastSurface.endsWith('ば');

        // Te-form / conditional connectors (て, で, ちゃ, じゃ, ば)
        const isTeConnector =
          next.pos === '助詞' &&
          next.pos_detail_1 === '接続助詞' &&
          TE_CONNECTORS.has(next.surface_form);

        if (isAuxiliary || isAttachedVerb || isAttachedNegAdj || isTeConnector) {
          combinedSurface += next.surface_form;
          combinedReading += nextRead;
          lastForm = next.conjugated_form ?? lastForm;
          lastSurface = next.surface_form;
          i++;
        } else {
          break;
        }
      }

      units.push({
        surface: combinedSurface,
        baseForm: basic,
        reading: combinedReading,
        pos: m.pos,
        posDetail1: m.pos_detail_1,
        conjugatedType: m.conjugated_type && m.conjugated_type !== '*' ? m.conjugated_type : undefined,
        isWord: isJapaneseWord(combinedSurface) && !NON_WORD_KANA_REGEX.test(combinedSurface),
      });
      continue;
    }

    // 2. Standalone copula/auxiliary chains (だっ+た -> だった, でし+た -> でした, でしょ+う -> でしょう, だろ+う -> だろう)
    if (m.pos === '助動詞' && i + 1 < morphemes.length && morphemes[i + 1].pos === '助動詞') {
      let combinedSurface = surface;
      let combinedReading = reading;
      while (i + 1 < morphemes.length && morphemes[i + 1].pos === '助動詞') {
        const next = morphemes[i + 1];
        const nextRead =
          next.reading && next.reading !== '*' ? katakanaToHiragana(next.reading) : next.surface_form;
        combinedSurface += next.surface_form;
        combinedReading += nextRead;
        i++;
      }
      units.push({
        surface: combinedSurface,
        baseForm: combinedSurface,
        reading: combinedReading,
        pos: '助動詞',
        posDetail1: '*',
        isWord: true,
      });
      continue;
    }

    // 3. Honorific prefix お/ご + Noun (e.g. お + 姉ちゃん -> お姉ちゃん, ご + 飯 -> ご飯)
    if (
      m.pos === '接頭詞' &&
      m.pos_detail_1 === '名詞接続' &&
      (surface === 'お' || surface === 'ご') &&
      i + 1 < morphemes.length &&
      morphemes[i + 1].pos === '名詞'
    ) {
      const next = morphemes[i + 1];
      const nextRead =
        next.reading && next.reading !== '*' ? katakanaToHiragana(next.reading) : next.surface_form;
      units.push({
        surface: surface + next.surface_form,
        baseForm: surface + (next.basic_form !== '*' ? next.basic_form : next.surface_form),
        reading: reading + nextRead,
        pos: '名詞',
        posDetail1: next.pos_detail_1,
        isWord: true,
      });
      i++;
      continue;
    }

    // 4. Everything else (nouns, adverbs, particles, punctuation, stray small kana)
    const isSymbol =
      m.pos === '記号' || !isJapaneseWord(surface) || NON_WORD_KANA_REGEX.test(surface);
    units.push({
      surface,
      baseForm: basic,
      reading,
      pos: m.pos,
      posDetail1: m.pos_detail_1,
      conjugatedType: m.conjugated_type && m.conjugated_type !== '*' ? m.conjugated_type : undefined,
      isWord: !isSymbol,
    });
  }

  // Pass 2: Dictionary-verified expression & compound merging
  // - Particle-chained idioms/proverbs, longest first (藪+を+つついて+蛇+を+出す -> 藪をつついて蛇を出す,
  //   蛙+の+面+に+水, 目+に+角+を+立てる)
  // - 3-unit idiomatic expressions (e.g. 気 + を + そらす -> 気をそらす, 気 + を + そらした -> surface 気をそらした / baseForm 気をそらす)
  // - 2-unit compounds (e.g. 廃 + 課金 -> 廃課金, 依頼 + 人 -> 依頼人, 見 + 定めた -> baseForm 見定める)
  const finalUnits: MergedUnit[] = [];
  for (let i = 0; i < units.length; i++) {
    const cur = units[i];
    const mid = units[i + 1];
    const third = units[i + 2];

    // 0. Longest-first particle chains (2-3 links) verified against JMdict
    const chain = tryChainMerge(i);
    if (chain) {
      finalUnits.push({
        surface: chain.surface,
        baseForm: chain.baseForm,
        reading: chain.reading,
        pos: chain.pos,
        posDetail1: chain.posDetail1,
        conjugatedType: chain.conjugatedType,
        isWord: true,
      });
      i = chain.end;
      continue;
    }

    if (
      cur.isWord &&
      mid?.isWord &&
      third?.isWord &&
      EXPRESSION_PARTICLES.has(mid.surface)
    ) {
      const tripleBase = cur.surface + mid.surface + third.baseForm;
      const tripleSurface = cur.surface + mid.surface + third.surface;
      const matchedBase = isVerifiedCompound(tripleBase);
      const matchedSurface = matchedBase || isVerifiedCompound(tripleSurface);
      if (matchedSurface) {
        const resolvedBase = matchedBase ? tripleBase : tripleSurface;
        finalUnits.push({
          surface: tripleSurface,
          baseForm: resolvedBase,
          reading:
            readingCache[tripleSurface] ||
            (tripleSurface === resolvedBase ? readingCache[resolvedBase] : undefined) ||
            cur.reading + mid.reading + third.reading,
          pos: third.pos,
          posDetail1: third.posDetail1,
          conjugatedType: third.conjugatedType,
          isWord: true,
        });
        i += 2;
        continue;
      }
    }

    if (cur.isWord && mid?.isWord) {
      const pairBase = cur.surface + mid.baseForm;
      const pairSurface = cur.surface + mid.surface;
      const matchedBase = isVerifiedCompound(pairBase);
      const matchedSurface = matchedBase || isVerifiedCompound(pairSurface);
      if (matchedSurface) {
        const resolvedBase = matchedBase ? pairBase : pairSurface;
        finalUnits.push({
          surface: pairSurface,
          baseForm: resolvedBase,
          reading:
            readingCache[pairSurface] ||
            (pairSurface === resolvedBase ? readingCache[resolvedBase] : undefined) ||
            cur.reading + mid.reading,
          pos: mid.pos === '動詞' ? mid.pos : cur.pos,
          posDetail1: mid.pos === '動詞' ? mid.posDetail1 : cur.posDetail1,
          conjugatedType: mid.conjugatedType ?? cur.conjugatedType,
          isWord: true,
        });
        i += 1;
        continue;
      }
    }

    finalUnits.push(cur);
  }

  const tokens: Token[] = finalUnits.map((u) => {
    if (!u.isWord) {
      return {
        surface: u.surface,
        baseForm: u.surface,
        isWord: false,
        hasKanji: false,
        status: 'ignored' as WordStatus,
      };
    }

    const candidates = Array.from(new Set([u.baseForm, u.surface, ...deconjugate(u.baseForm), ...deconjugate(u.surface)]));
    const localEntry = lookupLocal(u.baseForm) ?? lookupLocal(u.surface);

    const baseReading =
      readingCache[u.baseForm] ||
      localEntry?.reading ||
      (u.surface === u.baseForm ? u.reading : undefined);

    const vocabMatch = findVocabEntry(candidates, baseReading, vocabMap, readingIndex);
    const baseForm = vocabMatch?.baseForm ?? localEntry?.word ?? u.baseForm;
    const vocabHit = vocabMatch?.entry;

    const hasKanji = containsKanji(u.surface);
    const displayReading =
      (u.surface === baseForm ? vocabHit?.reading : undefined) ||
      u.reading ||
      readingCache[baseForm] ||
      localEntry?.reading;

    const isGrammarNominalizer =
      u.pos === '名詞' && u.posDetail1 === '非自立' && (u.surface === 'ん' || u.surface === 'の');

    let status: WordStatus = 'unknown';
    if (vocabHit) {
      status = vocabHit.status;
    } else if (
      u.pos === '助詞' ||
      u.pos === '助動詞' ||
      u.pos === 'フィラー' ||
      isGrammarNominalizer ||
      PARTICLE_SET.has(u.surface) ||
      PARTICLE_SET.has(baseForm)
    ) {
      status = 'ignored';
    }

    const token: Token = {
      surface: u.surface,
      baseForm,
      reading: hasKanji ? displayReading : undefined,
      isWord: true,
      hasKanji,
      status,
      ...(u.pos && u.pos !== '*' ? { pos: u.pos } : {}),
      ...(u.posDetail1 && u.posDetail1 !== '*' ? { posDetail: u.posDetail1 } : {}),
      ...(u.conjugatedType ? { conjugatedType: u.conjugatedType } : {}),
    };
    if (vocabHit?.isLeech) token.isLeech = true;
    if (vocabHit?.ankiInterval !== undefined) token.ankiInterval = vocabHit.ankiInterval;
    return token;
  });

  return mergeMweTokens(tokens, vocabMap, readingIndex);
}
