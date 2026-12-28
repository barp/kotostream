import type { DictionaryEntry, LookupContext, Token } from '../types';
import { deconjugate } from './deconjugator';

export type CanonicalPos =
  | 'verb'
  | 'i-adj'
  | 'na-adj'
  | 'noun'
  | 'adverb'
  | 'pronoun'
  | 'particle'
  | 'conjunction'
  | 'interjection'
  | 'expression'
  | 'copula';

export type VerbConjClass =
  | 'v5u'
  | 'v5k'
  | 'v5g'
  | 'v5s'
  | 'v5t'
  | 'v5n'
  | 'v5b'
  | 'v5m'
  | 'v5r'
  | 'v5'
  | 'v1'
  | 'vs'
  | 'vk';

export interface EntryGrammaticalProfile {
  posSet: Set<CanonicalPos>;
  conjClasses: Set<VerbConjClass>;
  isDirectVerb: boolean;
  takesSuru: boolean;
  isTransitive: boolean;
  isIntransitive: boolean;
  usuallyKana: boolean;
}

export interface InferredInflection {
  pos?: CanonicalPos;
  conjClass?: VerbConjClass;
  isPassive: boolean;
  isInflected: boolean;
}

const KANJI_REGEX = /[\u4E00-\u9FFF\u3400-\u4DBF\uF900-\uFAFF]/;
const WHITESPACE_OR_PUNCT_REGEX = /^[\s、。！？…・,.\-!?「」『』（）()【】［］\[\]〜～♪♫]+$/;

const GODAN_ROW_INFLECTIONS: Record<
  string,
  { conjClass: VerbConjClass; stems: string[]; passivePrefix?: string }
> = {
  う: { conjClass: 'v5u', stems: ['わ', 'い', 'え', 'お', 'っ'], passivePrefix: 'われ' },
  く: { conjClass: 'v5k', stems: ['か', 'き', 'け', 'こ', 'いた', 'いて', 'いちゃ', 'いっち', 'っ'], passivePrefix: 'かれ' },
  ぐ: { conjClass: 'v5g', stems: ['が', 'ぎ', 'げ', 'ご', 'いだ', 'いで', 'いじゃ', 'いんじ'], passivePrefix: 'がれ' },
  す: { conjClass: 'v5s', stems: ['さ', 'し', 'せ', 'そ'], passivePrefix: 'され' },
  つ: { conjClass: 'v5t', stems: ['た', 'ち', 'て', 'と', 'っ'], passivePrefix: 'たれ' },
  ぬ: { conjClass: 'v5n', stems: ['な', 'に', 'ね', 'の', 'んだ', 'んで', 'んじゃ', 'んじ'], passivePrefix: 'なれ' },
  ぶ: { conjClass: 'v5b', stems: ['ば', 'び', 'べ', 'ぼ', 'んだ', 'んで', 'んじゃ', 'んじ'], passivePrefix: 'ばれ' },
  む: { conjClass: 'v5m', stems: ['ま', 'み', 'め', 'も', 'んだ', 'んで', 'んじゃ', 'んじ'], passivePrefix: 'まれ' },
  る: { conjClass: 'v5r', stems: ['ら', 'り', 'れ', 'ろ', 'っ'], passivePrefix: 'られ' },
};

const ICHIDAN_TAILS = [
  'られ',
  'させ',
  'ない',
  'なかっ',
  'ねえ',
  'ねぇ',
  'ねー',
  'ます',
  'まし',
  'ませ',
  'てい',
  'てる',
  'てた',
  'て',
  'た',
  'よう',
  'たい',
  'たく',
  'たかっ',
  'ちゃ',
  'ちま',
  'れば',
  'ろ',
  'よ',
  'ず',
  'ぬ',
];

const I_ADJ_TAILS = ['かった', 'くない', 'くなかった', 'くて', 'ければ', 'く', 'さ', 'そう', 'すぎ'];

const NOUN_FOLLOWING_PARTICLES = new Set(['の', 'は', 'が', 'を', 'だ', 'です', 'だった', 'でした', 'だろ', 'だろう', 'でしょ', 'でしょう']);
const DEMONSTRATIVE_MODIFIERS = new Set(['この', 'その', 'あの', 'どの', 'ある', 'こんな', 'そんな', 'あんな', 'どんな']);

function hasKanji(text: string): boolean {
  return KANJI_REGEX.test(text);
}

/**
 * Infers verb/adjective POS and conjugation class directly from a conjugated
 * `surface` and its candidate dictionary `baseForm`, even without MeCab metadata.
 */
export function inferInflectionContext(surface: string, baseForm: string): InferredInflection {
  const s = surface.trim();
  const b = baseForm.trim();

  if (!s || !b || s === b) {
    return { isPassive: false, isInflected: false };
  }

  // Irregular 来る / くる
  if (b === '来る' || b === 'くる') {
    if (/^(?:来|き|こ)/.test(s)) {
      return {
        pos: 'verb',
        conjClass: 'vk',
        isPassive: s.includes('られ') || s.includes('こられ'),
        isInflected: true,
      };
    }
  }

  // Suru verbs (する / 〜する)
  if (b === 'する' || (b.length > 2 && b.endsWith('する'))) {
    const prefix = b.slice(0, -2);
    if (s.startsWith(prefix)) {
      const tail = s.slice(prefix.length);
      if (/^(?:し|さ|せ|す|でき)/.test(tail)) {
        return {
          pos: 'verb',
          conjClass: 'vs',
          isPassive: tail.startsWith('され'),
          isInflected: true,
        };
      }
    }
  }

  // I-adjectives ending in い (and 良い/いい -> よかった)
  if (b.endsWith('い') && b.length >= 2) {
    const stem = b.slice(0, -1);
    if (s.startsWith(stem)) {
      const tail = s.slice(stem.length);
      if (I_ADJ_TAILS.some((t) => tail.startsWith(t))) {
        return { pos: 'i-adj', isPassive: false, isInflected: true };
      }
    }
    if ((b === '良い' || b === 'いい' || b === 'よい') && /^(?:よ|良)(?:かっ|く|けれ)/.test(s)) {
      return { pos: 'i-adj', isPassive: false, isInflected: true };
    }
  }

  // Godan & Ichidan verbs
  const lastKana = b.slice(-1);
  const stem = b.slice(0, -1);
  if (stem.length >= 1 && s.startsWith(stem)) {
    const tail = s.slice(stem.length);

    if (lastKana === 'る') {
      // Distinguish Godan-ru (ら/り/ろ/っ) from Ichidan (た/て/ない/ます/られ/させ/よう/たい/ちゃ/ちま)
      if (/^(?:ら|り|ろ|っ)/.test(tail)) {
        return {
          pos: 'verb',
          conjClass: 'v5r',
          isPassive: tail.startsWith('られ'),
          isInflected: true,
        };
      }
      if (ICHIDAN_TAILS.some((t) => tail.startsWith(t))) {
        return {
          pos: 'verb',
          conjClass: 'v1',
          isPassive: tail.startsWith('られ'),
          isInflected: true,
        };
      }
      if (tail.startsWith('れ')) {
        // Could be ra-nuki potential/passive ichidan OR godan-ru potential/imperative
        return {
          pos: 'verb',
          isPassive: true,
          isInflected: true,
        };
      }
    } else if (GODAN_ROW_INFLECTIONS[lastKana]) {
      const info = GODAN_ROW_INFLECTIONS[lastKana];
      if (info.stems.some((st) => tail.startsWith(st))) {
        return {
          pos: 'verb',
          conjClass: info.conjClass,
          isPassive: Boolean(info.passivePrefix && tail.startsWith(info.passivePrefix)),
          isInflected: true,
        };
      }
    }
  }

  // Fallback for kanji baseForm matched against kana surface (e.g. surface=きった, base=切る)
  if (hasKanji(b) && !hasKanji(s)) {
    if (/(?:かれ|がれ|され|たれ|なれ|ばれ|まれ|られ|われ)/.test(s)) {
      return { pos: 'verb', isPassive: true, isInflected: true };
    }
    if (/(?:った|って|いた|いて|いだ|いで|んだ|んで|した|して|ない|なかった|ます|ました|てる|てた|ている|ていた|ちゃう|ちゃった|ちまう|ちまった)$/.test(s)) {
      return { pos: 'verb', isPassive: false, isInflected: true };
    }
  }

  return { isPassive: false, isInflected: false };
}

/**
 * Maps MeCab IPADIC `pos`, `posDetail`, and `conjugatedType` to canonical grammatical hints.
 */
function parseMeCabContext(context?: LookupContext): {
  primaryPos?: CanonicalPos;
  secondaryPos: Set<CanonicalPos>;
  conjClass?: VerbConjClass;
  isSuruNoun: boolean;
} {
  const secondaryPos = new Set<CanonicalPos>();
  let primaryPos: CanonicalPos | undefined;
  let conjClass: VerbConjClass | undefined;
  let isSuruNoun = false;

  const pos = context?.pos?.trim();
  const detail = context?.posDetail?.trim();
  const conj = context?.conjugatedType?.trim();

  if (pos === '動詞') {
    primaryPos = 'verb';
    if (conj) {
      if (conj.startsWith('一段')) conjClass = 'v1';
      else if (conj.startsWith('サ変')) conjClass = 'vs';
      else if (conj.startsWith('カ変')) conjClass = 'vk';
      else if (conj.startsWith('五段・カ行')) conjClass = 'v5k';
      else if (conj.startsWith('五段・ガ行')) conjClass = 'v5g';
      else if (conj.startsWith('五段・サ行')) conjClass = 'v5s';
      else if (conj.startsWith('五段・タ行')) conjClass = 'v5t';
      else if (conj.startsWith('五段・ナ行')) conjClass = 'v5n';
      else if (conj.startsWith('五段・バ行')) conjClass = 'v5b';
      else if (conj.startsWith('五段・マ行')) conjClass = 'v5m';
      else if (conj.startsWith('五段・ラ行')) conjClass = 'v5r';
      else if (conj.startsWith('五段・ワ行')) conjClass = 'v5u';
      else if (conj.startsWith('五段')) conjClass = 'v5';
    }
  } else if (pos === '形容詞') {
    primaryPos = 'i-adj';
  } else if (pos === '形容動詞') {
    primaryPos = 'na-adj';
  } else if (pos === '名詞') {
    if (detail === '形容動詞語幹') {
      primaryPos = 'na-adj';
      secondaryPos.add('noun');
    } else if (detail === '代名詞') {
      primaryPos = 'pronoun';
      secondaryPos.add('noun');
    } else if (detail === '副詞可能') {
      primaryPos = 'noun';
      secondaryPos.add('adverb');
    } else {
      primaryPos = 'noun';
      if (detail === 'サ変接続') {
        isSuruNoun = true;
      }
    }
  } else if (pos === '副詞') {
    primaryPos = 'adverb';
  } else if (pos === '助詞') {
    primaryPos = 'particle';
  } else if (pos === '接続詞') {
    primaryPos = 'conjunction';
  } else if (pos === '感動詞') {
    primaryPos = 'interjection';
  } else if (pos === '助動詞') {
    primaryPos = 'copula';
  } else if (pos === '連体詞') {
    primaryPos = 'na-adj';
  }

  return { primaryPos, secondaryPos, conjClass, isSuruNoun };
}

/**
 * Extracts normalized grammatical properties from a DictionaryEntry's senses,
 * Yomitan inflection rules, and JMdict/local POS tags.
 */
export function extractEntryGrammaticalProfile(entry: DictionaryEntry): EntryGrammaticalProfile {
  const posSet = new Set<CanonicalPos>();
  const conjClasses = new Set<VerbConjClass>();
  let isDirectVerb = false;
  let takesSuru = false;
  let isTransitive = false;
  let isIntransitive = false;
  let usuallyKana = Boolean(entry.usuallyKana);

  const rawTags: string[] = [];
  for (const sense of entry.senses) {
    for (const p of sense.partsOfSpeech) {
      if (p) rawTags.push(p);
    }
  }
  for (const rule of entry.inflectionRules ?? []) {
    if (rule) rawTags.push(rule);
  }

  const wordEndsSuru = entry.word.endsWith('する') || entry.reading.endsWith('する') || entry.word.endsWith('ずる');

  for (const raw of rawTags) {
    const tag = raw.trim();
    const lower = tag.toLowerCase();
    if (!lower) continue;

    if (lower === 'uk' || lower.includes('usually written using kana')) {
      usuallyKana = true;
      continue;
    }

    // Exact JMdict / Yomitan verb conjugation classes
    if (lower === 'v5u' || lower === 'v5u-s' || lower.includes("godan verb with 'u' ending")) {
      posSet.add('verb');
      conjClasses.add('v5u');
      conjClasses.add('v5');
      isDirectVerb = true;
    } else if (
      lower === 'v5k' ||
      lower === 'v5k-s' ||
      lower.includes("godan verb with 'ku' ending") ||
      lower.includes('godan verb - iku')
    ) {
      posSet.add('verb');
      conjClasses.add('v5k');
      conjClasses.add('v5');
      isDirectVerb = true;
    } else if (lower === 'v5g' || lower.includes("godan verb with 'gu' ending")) {
      posSet.add('verb');
      conjClasses.add('v5g');
      conjClasses.add('v5');
      isDirectVerb = true;
    } else if (lower === 'v5s' || lower.includes("godan verb with 'su' ending")) {
      posSet.add('verb');
      conjClasses.add('v5s');
      conjClasses.add('v5');
      isDirectVerb = true;
    } else if (lower === 'v5t' || lower.includes("godan verb with 'tsu' ending")) {
      posSet.add('verb');
      conjClasses.add('v5t');
      conjClasses.add('v5');
      isDirectVerb = true;
    } else if (lower === 'v5n' || lower.includes("godan verb with 'nu' ending")) {
      posSet.add('verb');
      conjClasses.add('v5n');
      conjClasses.add('v5');
      isDirectVerb = true;
    } else if (lower === 'v5b' || lower.includes("godan verb with 'bu' ending")) {
      posSet.add('verb');
      conjClasses.add('v5b');
      conjClasses.add('v5');
      isDirectVerb = true;
    } else if (lower === 'v5m' || lower.includes("godan verb with 'mu' ending")) {
      posSet.add('verb');
      conjClasses.add('v5m');
      conjClasses.add('v5');
      isDirectVerb = true;
    } else if (
      lower === 'v5r' ||
      lower === 'v5r-i' ||
      lower === 'v5aru' ||
      lower.includes("godan verb with 'ru' ending") ||
      lower.includes('godan verb - -aru')
    ) {
      posSet.add('verb');
      conjClasses.add('v5r');
      conjClasses.add('v5');
      isDirectVerb = true;
    } else if (lower === 'v5' || lower.includes('godan verb') || tag.includes('動五')) {
      posSet.add('verb');
      conjClasses.add('v5');
      isDirectVerb = true;
    } else if (
      lower === 'v1' ||
      lower === 'v1-s' ||
      lower.includes('ichidan verb') ||
      tag.includes('動上一') ||
      tag.includes('動下一') ||
      tag.includes('動一')
    ) {
      posSet.add('verb');
      conjClasses.add('v1');
      isDirectVerb = true;
    } else if (lower === 'vk' || lower.includes('kuru verb')) {
      posSet.add('verb');
      conjClasses.add('vk');
      isDirectVerb = true;
    } else if (lower === 'vs' || lower === 'vs-s' || lower === 'vs-i' || lower === 'vs-c' || lower.includes('suru verb')) {
      takesSuru = true;
      conjClasses.add('vs');
      if (wordEndsSuru || lower === 'vs-i' || lower.includes('included') || lower.includes('special class')) {
        posSet.add('verb');
        isDirectVerb = true;
      }
    } else if (lower === 'vi' || lower.includes('intransitive verb') || tag.includes('自動')) {
      isIntransitive = true;
      posSet.add('verb');
      isDirectVerb = true;
    } else if (lower === 'vt' || lower.includes('transitive verb') || tag.includes('他動')) {
      isTransitive = true;
      posSet.add('verb');
      isDirectVerb = true;
    } else if (lower === 'verb' || lower === '動詞' || (lower.includes('verb') && !lower.includes('adverb'))) {
      posSet.add('verb');
      isDirectVerb = true;
    }

    // Check transitivity even when combined in a phrase
    if (lower.includes('intransitive')) {
      isIntransitive = true;
    } else if (lower.includes('transitive')) {
      isTransitive = true;
    }

    // Adjectives
    if (
      lower === 'adj-i' ||
      lower === 'adj-ix' ||
      lower === 'i-adj' ||
      lower.includes('i-adjective') ||
      lower.includes('keiyoushi') ||
      tag === '形容詞' ||
      tag === '形'
    ) {
      posSet.add('i-adj');
    }
    if (
      lower === 'adj-na' ||
      lower === 'na-adj' ||
      lower.includes('na-adjective') ||
      lower.includes('keiyodoshi') ||
      lower.includes('adjectival noun') ||
      tag === '形容動詞' ||
      tag === '形動'
    ) {
      posSet.add('na-adj');
    }

    // Adverbs
    if (lower === 'adv' || lower === 'adv-to' || lower.includes('adverb') || lower.includes('fukushi') || tag === '副詞' || tag === '副') {
      posSet.add('adverb');
    }

    // Pronouns & Nouns
    if (lower === 'pn' || lower.includes('pronoun') || tag === '代名詞') {
      posSet.add('pronoun');
      posSet.add('noun');
    }
    if (
      lower === 'n' ||
      lower === 'n-adv' ||
      lower === 'n-t' ||
      lower === 'n-pref' ||
      lower === 'n-suf' ||
      (lower.includes('noun') && !lower.includes('pronoun') && !lower.includes('adjectival noun')) ||
      tag === '名詞' ||
      tag === '名'
    ) {
      posSet.add('noun');
      if (lower === 'n-adv') posSet.add('adverb');
    }

    // Particles / Conjunctions / Interjections / Expressions / Copula
    if (lower === 'prt' || lower.includes('particle') || tag === '助詞') {
      posSet.add('particle');
    }
    if (lower === 'conj' || lower.includes('conjunction') || tag === '接続詞') {
      posSet.add('conjunction');
    }
    if (lower === 'int' || lower.includes('interjection') || tag === '感動詞') {
      posSet.add('interjection');
    }
    if (lower === 'exp' || lower.includes('expression')) {
      posSet.add('expression');
    }
    if (lower === 'cop' || lower.includes('copula') || tag === '助動詞') {
      posSet.add('copula');
    }
  }

  return {
    posSet,
    conjClasses,
    isDirectVerb,
    takesSuru,
    isTransitive,
    isIntransitive,
    usuallyKana,
  };
}

function getEntryAllForms(entry: DictionaryEntry): Set<string> {
  const forms = new Set<string>();
  if (entry.word) forms.add(entry.word);
  if (entry.reading) forms.add(entry.reading);
  for (const alt of entry.altForms ?? []) {
    if (alt) forms.add(alt);
  }
  return forms;
}

function getJlptBonus(jlpt?: string[]): number {
  if (!jlpt || jlpt.length === 0) return 0;
  let best = 0;
  for (const tag of jlpt) {
    const upper = tag.toUpperCase();
    if (upper.includes('N5')) best = Math.max(best, 6);
    else if (upper.includes('N4')) best = Math.max(best, 5);
    else if (upper.includes('N3')) best = Math.max(best, 4);
    else if (upper.includes('N2')) best = Math.max(best, 3);
    else if (upper.includes('N1')) best = Math.max(best, 2);
  }
  return best;
}

/**
 * Ranks a list of candidate dictionary entries by likelihood for the given token and
 * surrounding sentence context. Pure, deterministic, and runs in <0.1ms.
 */
export function rankDictionaryMatches(
  matches: DictionaryEntry[],
  params: {
    word: string;
    surface?: string;
    candidates?: string[];
    context?: LookupContext;
  }
): DictionaryEntry[] {
  if (matches.length <= 1) return matches.slice();

  const primary = params.word.trim();
  const surface = params.surface?.trim() || primary;
  const candidateList: string[] = [];
  const seenCand = new Set<string>();
  const addCand = (c: string) => {
    const trimmed = c.trim();
    if (trimmed && !seenCand.has(trimmed)) {
      seenCand.add(trimmed);
      candidateList.push(trimmed);
    }
  };

  addCand(primary);
  for (const c of params.candidates ?? []) addCand(c);
  for (const c of deconjugate(primary)) addCand(c);
  if (surface && surface !== primary) {
    addCand(surface);
    for (const c of deconjugate(surface)) addCand(c);
  }

  // Deduplicate entries by (word, reading) while preserving original order
  const deduped: DictionaryEntry[] = [];
  const seenKeys = new Set<string>();
  for (const entry of matches) {
    const key = `${entry.word}\0${entry.reading}`;
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    deduped.push(entry);
  }

  const mecab = parseMeCabContext(params.context);
  const surfaceInflection = inferInflectionContext(surface, primary);
  const tokenHasKanji = hasKanji(surface) || hasKanji(primary);

  const prevSurface = params.context?.prevSurface?.trim();
  const nextSurface = params.context?.nextSurface?.trim();
  const nextPos = params.context?.nextPos?.trim();

  const scored = deduped.map((entry, idx) => {
    let score = 0;
    const profile = extractEntryGrammaticalProfile(entry);
    const forms = getEntryAllForms(entry);

    // 1. Form / Candidate Matching & Orthography
    const matchesPrimaryWord = entry.word === primary || Boolean(entry.altForms?.includes(primary));
    const matchesPrimaryReading = entry.reading === primary;
    const matchesSurfaceExact = entry.word === surface || entry.reading === surface || Boolean(entry.altForms?.includes(surface));

    let bestCandidateIndex = -1;
    let matchedCandidateForm: string | undefined;
    for (let i = 0; i < candidateList.length; i++) {
      if (forms.has(candidateList[i])) {
        bestCandidateIndex = i;
        matchedCandidateForm = candidateList[i];
        break;
      }
    }

    if (matchesPrimaryWord || matchesPrimaryReading) {
      score += 32;
    } else if (bestCandidateIndex >= 0) {
      // Earlier candidates (shallow deconjugations) outrank deep speculative ones
      score += Math.max(8, 28 - bestCandidateIndex * 2.5);
    } else {
      // Fuzzy / unrelated Jisho fallback that doesn't actually match any candidate form
      score -= 130;
    }

    if (tokenHasKanji) {
      // When the subtitle explicitly uses kanji, strongly prefer entries matching that kanji
      const kanjiTargets = [primary, surface, ...candidateList.filter(hasKanji)];
      const exactKanjiMatch = kanjiTargets.some(
        (kt) => hasKanji(kt) && (entry.word === kt || Boolean(entry.altForms?.includes(kt)))
      );
      if (exactKanjiMatch) {
        score += 95;
      } else if (hasKanji(entry.word)) {
        // Different kanji homophone for a kanji-written subtitle token
        score -= 75;
      }
    } else {
      // Token is kana-only (e.g. しごかれてた, どっち)
      if (profile.usuallyKana || !hasKanji(entry.word)) {
        score += 10;
      }
    }

    // 2. Determine effective inflection & grammatical expectations for THIS candidate
    const entryInflection =
      surfaceInflection.isInflected
        ? surfaceInflection
        : matchedCandidateForm && matchedCandidateForm !== surface
          ? inferInflectionContext(surface, matchedCandidateForm)
          : entry.reading && entry.reading !== surface
            ? inferInflectionContext(surface, entry.reading)
            : surfaceInflection;

    const isInflected = surfaceInflection.isInflected || entryInflection.isInflected;
    const expectedPos = mecab.primaryPos ?? entryInflection.pos;
    const expectedConjClass = mecab.conjClass ?? entryInflection.conjClass;
    const isPassive = surfaceInflection.isPassive || entryInflection.isPassive;

    // 3. POS & Conjugation Compatibility (decisive signal!)
    if (isInflected && (expectedPos === 'verb' || expectedPos === 'i-adj')) {
      if (expectedPos === 'verb') {
        if (profile.isDirectVerb) {
          score += 110;
          if (expectedConjClass) {
            if (profile.conjClasses.has(expectedConjClass)) {
              score += 40;
            } else if (expectedConjClass.startsWith('v5') && profile.conjClasses.has('v5')) {
              // Generic godan tag (e.g. Yomitan 'v5' without row)
              score += 25;
            } else if (profile.conjClasses.size > 0) {
              // Known verb of a DIFFERENT conjugation class (e.g. Ichidan 変える vs Godan-ru 帰った)
              score -= 55;
            }
          }
        } else if (profile.takesSuru && expectedConjClass === 'vs') {
          score += 80;
        } else if (profile.posSet.size > 0) {
          // Non-verb (e.g. 至極 Adverb/Noun) CANNOT be inflected as しごかれてた!
          score -= 95;
        }
      } else if (expectedPos === 'i-adj') {
        if (profile.posSet.has('i-adj')) {
          score += 110;
        } else if (profile.posSet.size > 0) {
          score -= 90;
        }
      }
    } else if (expectedPos) {
      // Uninflected token with MeCab POS tag (e.g. しごく当然だ -> 副詞 -> 至極)
      if (profile.posSet.has(expectedPos)) {
        score += 48;
        if (expectedPos === 'verb' && expectedConjClass) {
          if (profile.conjClasses.has(expectedConjClass)) {
            score += 20;
          } else if (profile.conjClasses.size > 0 && !profile.conjClasses.has('v5')) {
            score -= 20;
          }
        }
      } else if (
        (mecab.isSuruNoun && profile.takesSuru) ||
        Array.from(mecab.secondaryPos).some((sp) => profile.posSet.has(sp))
      ) {
        score += 36;
      } else if (profile.posSet.size > 0) {
        score -= 36;
      }
    }

    // Small bonus for an exact lexicalized surface match when POS doesn't contradict it
    if (matchesSurfaceExact && !isInflected) {
      score += 8;
    }

    // 4. Sentence Neighbor / Syntactic Context
    if (prevSurface === 'を' && profile.isDirectVerb) {
      if (profile.isTransitive && !isPassive) score += 22;
      else if (profile.isIntransitive && !profile.isTransitive && !isPassive) score -= 12;
    }

    if (prevSurface === 'に' && isPassive && profile.isDirectVerb) {
      if (profile.isTransitive) score += 20;
    }

    if (prevSurface === 'が' && !isPassive && profile.isDirectVerb) {
      if (profile.isIntransitive && !profile.isTransitive) score += 10;
    }

    if ((prevSurface === 'の' || (prevSurface && DEMONSTRATIVE_MODIFIERS.has(prevSurface))) && !isInflected) {
      if (profile.posSet.has('noun') || profile.posSet.has('na-adj')) {
        score += 24;
      }
    }

    if (nextSurface === 'な' && !isInflected) {
      if (profile.posSet.has('na-adj')) score += 32;
      else if (profile.posSet.has('verb')) score -= 18;
    }

    if (nextSurface && /^(?:する|した|して|しない|します|される|された|させる|できる)/.test(nextSurface)) {
      if (profile.takesSuru) score += 35;
    }

    if (nextSurface && NOUN_FOLLOWING_PARTICLES.has(nextSurface) && !isInflected) {
      if (profile.posSet.has('noun') || profile.posSet.has('na-adj') || profile.posSet.has('pronoun')) {
        score += 18;
      }
    }

    if (!isInflected && (nextPos === '動詞' || nextPos === '形容詞' || nextPos === '形容動詞')) {
      if (profile.posSet.has('adverb')) score += 22;
    }

    // 5. Frequency & Dictionary Tie-Breakers (strictly smaller than POS/context!)
    if (entry.isCommon) {
      score += 14;
    }
    score += getJlptBonus(entry.jlpt);
    // Preserve original dictionary ordering on ties
    score -= idx * 0.5;

    return { entry, score, idx };
  });

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.idx - b.idx;
  });

  return scored.map((s) => s.entry);
}

/**
 * Builds a LookupContext for `tokens[index]` by inspecting the token's own MeCab metadata
 * and its nearest non-whitespace/non-punctuation neighbors in the same sentence.
 */
export function buildLookupContextFromTokens(
  tokens: Token[],
  index: number,
  sentence?: string
): LookupContext {
  const token = tokens[index];
  const ctx: LookupContext = {};

  if (sentence?.trim()) {
    ctx.sentence = sentence.trim();
  }
  if (token?.pos) ctx.pos = token.pos;
  if (token?.posDetail) ctx.posDetail = token.posDetail;
  if (token?.conjugatedType) ctx.conjugatedType = token.conjugatedType;

  for (let i = index - 1; i >= 0; i--) {
    const prev = tokens[i];
    if (!prev?.surface || WHITESPACE_OR_PUNCT_REGEX.test(prev.surface)) continue;
    ctx.prevSurface = prev.surface;
    if (prev.pos) ctx.prevPos = prev.pos;
    break;
  }

  for (let i = index + 1; i < tokens.length; i++) {
    const next = tokens[i];
    if (!next?.surface || WHITESPACE_OR_PUNCT_REGEX.test(next.surface)) continue;
    ctx.nextSurface = next.surface;
    if (next.pos) ctx.nextPos = next.pos;
    break;
  }

  return ctx;
}

/**
 * Formats a concise human-readable part-of-speech label for a DictionaryEntry
 * in compact match-picker UIs (e.g. "Godan verb", "Ichidan verb", "Adverb", "Noun").
 */
export function formatEntryPosLabel(entry: DictionaryEntry): string {
  const profile = extractEntryGrammaticalProfile(entry);

  if (profile.isDirectVerb) {
    if (profile.conjClasses.has('v1')) return 'Ichidan verb';
    if (profile.conjClasses.has('vs')) return 'Suru verb';
    if (profile.conjClasses.has('vk')) return 'Kuru verb';
    if (profile.conjClasses.has('v5')) return 'Godan verb';
    return 'Verb';
  }
  if (profile.posSet.has('i-adj')) return 'i-adj';
  if (profile.posSet.has('na-adj')) return profile.posSet.has('adverb') ? 'Adv / na-adj' : 'na-adj';
  if (profile.posSet.has('adverb')) return 'Adverb';
  if (profile.posSet.has('pronoun')) return 'Pronoun';
  if (profile.posSet.has('noun')) return profile.takesSuru ? 'Noun / suru' : 'Noun';
  if (profile.posSet.has('expression')) return 'Expression';
  if (profile.posSet.has('particle')) return 'Particle';
  if (profile.posSet.has('conjunction')) return 'Conjunction';
  if (profile.posSet.has('interjection')) return 'Interjection';
  if (profile.posSet.has('copula')) return 'Copula';

  const firstRaw = entry.senses[0]?.partsOfSpeech[0]?.trim();
  return firstRaw ? firstRaw.slice(0, 22) : '';
}
