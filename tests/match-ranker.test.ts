import { strToU8, zipSync } from 'fflate';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { analyzeWithMeCab, getMeCabTokenizer } from '../src/background/mecab';
import { buildTokensFromMorphemes } from '../src/core/mecab-tokenizer';
import { lookupWordMatches } from '../src/core/dictionary';
import {
  buildLookupContextFromTokens,
  formatEntryPosLabel,
  inferInflectionContext,
  rankDictionaryMatches,
} from '../src/core/match-ranker';
import {
  importYomitanZip,
  lookupYomitanMatches,
  resetYomitanMemoryStoreForTests,
} from '../src/core/yomitan-dict';
import type { DictionaryEntry } from '../src/types';

function makeEntry(overrides: Partial<DictionaryEntry> & { word: string; reading: string }): DictionaryEntry {
  return {
    senses: [{ definitions: ['meaning'], partsOfSpeech: ['Noun'] }],
    source: 'jisho',
    ...overrides,
  };
}

describe('context-aware dictionary match ranking', () => {
  beforeAll(async () => {
    await getMeCabTokenizer();
  }, 15000);

  beforeEach(() => {
    resetYomitanMemoryStoreForTests();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetYomitanMemoryStoreForTests();
  });

  const shigokuAdverb = makeEntry({
    word: '至極',
    reading: 'しごく',
    isCommon: true,
    jlpt: ['N1'],
    senses: [
      {
        definitions: ['quite', 'very', 'extremely'],
        partsOfSpeech: ['Adverb (fukushi)', 'Na-adjective (keiyodoshi)', 'Noun'],
      },
    ],
  });

  const shigokuVerb = makeEntry({
    word: '扱く',
    reading: 'しごく',
    isCommon: false,
    usuallyKana: true,
    senses: [
      {
        definitions: ['to draw through the hand', 'to train hard', 'to put through the wringer'],
        partsOfSpeech: ["Godan verb with 'ku' ending", 'Transitive verb'],
      },
    ],
  });

  it('ranks 扱く ahead of 至極 for しごかれてたね using real MeCab tokenization & context', async () => {
    const morphemes = await analyzeWithMeCab('先輩にしごかれてたね');
    const tokens = buildTokensFromMorphemes(morphemes);
    const targetIdx = tokens.findIndex((t) => t.surface === 'しごかれてた');

    expect(targetIdx).toBeGreaterThanOrEqual(0);
    const target = tokens[targetIdx];
    expect(target.baseForm).toBe('しごく');
    expect(target.pos).toBe('動詞');
    expect(target.conjugatedType).toContain('五段・カ行');

    const context = buildLookupContextFromTokens(tokens, targetIdx, '先輩にしごかれてたね');
    expect(context.prevSurface).toBe('に');
    expect(context.nextSurface).toBe('ね');

    // Even when Jisho returns 至極 (isCommon: true) FIRST, 扱く must rank #1!
    const ranked = rankDictionaryMatches([shigokuAdverb, shigokuVerb], {
      word: target.baseForm,
      surface: target.surface,
      context,
    });

    expect(ranked.map((r) => r.word)).toEqual(['扱く', '至極']);
    expect(formatEntryPosLabel(ranked[0])).toBe('Godan verb');
    expect(formatEntryPosLabel(ranked[1])).toBe('Adv / na-adj');
  });

  it('ranks 扱く ahead of 至極 for しごかれてた even WITHOUT MeCab POS metadata (via inflection inference)', () => {
    const inf = inferInflectionContext('しごかれてた', 'しごく');
    expect(inf.isInflected).toBe(true);
    expect(inf.pos).toBe('verb');
    expect(inf.conjClass).toBe('v5k');
    expect(inf.isPassive).toBe(true);

    const ranked = rankDictionaryMatches([shigokuAdverb, shigokuVerb], {
      word: 'しごく',
      surface: 'しごかれてた',
    });

    expect(ranked[0].word).toBe('扱く');
    expect(ranked[1].word).toBe('至極');
  });

  it('ranks 至極 ahead of 扱く when しごく is used as an adverb (しごく当然だ)', async () => {
    const morphemes = await analyzeWithMeCab('しごく当然だ');
    const tokens = buildTokensFromMorphemes(morphemes);
    const targetIdx = tokens.findIndex((t) => t.surface === 'しごく');
    expect(targetIdx).toBeGreaterThanOrEqual(0);

    const context = buildLookupContextFromTokens(tokens, targetIdx, 'しごく当然だ');
    const ranked = rankDictionaryMatches([shigokuVerb, shigokuAdverb], {
      word: tokens[targetIdx].baseForm,
      surface: tokens[targetIdx].surface,
      context,
    });

    expect(ranked[0].word).toBe('至極');
    expect(ranked[1].word).toBe('扱く');
  });

  it('distinguishes Godan-ru vs Ichidan homophones by conjugation class (かえった -> 帰る, かえた -> 変える)', () => {
    const kaeruGodan = makeEntry({
      word: '帰る',
      reading: 'かえる',
      isCommon: true,
      senses: [{ definitions: ['to return', 'to go home'], partsOfSpeech: ["Godan verb with 'ru' ending", 'Intransitive verb'] }],
    });
    const kaeruIchidan = makeEntry({
      word: '変える',
      reading: 'かえる',
      isCommon: true,
      senses: [{ definitions: ['to change', 'to alter'], partsOfSpeech: ['Ichidan verb', 'Transitive verb'] }],
    });
    const kaeruNoun = makeEntry({
      word: '蛙',
      reading: 'かえる',
      isCommon: true,
      senses: [{ definitions: ['frog'], partsOfSpeech: ['Noun'] }],
    });

    const rankedPastGodan = rankDictionaryMatches([kaeruNoun, kaeruIchidan, kaeruGodan], {
      word: 'かえる',
      surface: 'かえった',
    });
    expect(rankedPastGodan[0].word).toBe('帰る');

    const rankedPastIchidan = rankDictionaryMatches([kaeruNoun, kaeruGodan, kaeruIchidan], {
      word: 'かえる',
      surface: 'かえた',
      context: { prevSurface: 'を' },
    });
    expect(rankedPastIchidan[0].word).toBe('変える');
  });

  it('uses surrounding particle context (を favors transitive, な favors na-adj, する favors suru-verb)', () => {
    const akeruTransitive = makeEntry({
      word: '開ける',
      reading: 'あける',
      isCommon: true,
      senses: [{ definitions: ['to open (door)'], partsOfSpeech: ['Ichidan verb', 'Transitive verb'] }],
    });
    const akeruIntransitive = makeEntry({
      word: '明ける',
      reading: 'あける',
      isCommon: true,
      senses: [{ definitions: ['to dawn', 'to end (period)'], partsOfSpeech: ['Ichidan verb', 'Intransitive verb'] }],
    });

    const withWo = rankDictionaryMatches([akeruIntransitive, akeruTransitive], {
      word: 'あける',
      surface: 'あけた',
      context: { prevSurface: 'を', pos: '動詞', conjugatedType: '一段' },
    });
    expect(withWo[0].word).toBe('開ける');

    const withGa = rankDictionaryMatches([akeruTransitive, akeruIntransitive], {
      word: 'あける',
      surface: 'あけた',
      context: { prevSurface: 'が', pos: '動詞', conjugatedType: '一段' },
    });
    expect(withGa[0].word).toBe('明ける');
  });

  it('collects ALL Jisho homophone matches and orders them by context in lookupWordMatches', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          data: [
            {
              slug: '至極',
              is_common: true,
              jlpt: ['jlpt-n1'],
              japanese: [{ word: '至極', reading: 'しごく' }],
              senses: [
                {
                  english_definitions: ['quite', 'very', 'extremely'],
                  parts_of_speech: ['Adverb (fukushi)', 'Na-adjective (keiyodoshi)', 'Noun'],
                  tags: [],
                },
              ],
            },
            {
              slug: '扱く',
              is_common: false,
              jlpt: [],
              japanese: [{ word: '扱く', reading: 'しごく' }],
              senses: [
                {
                  english_definitions: ['to draw through the hand', 'to train hard', 'to put through the wringer'],
                  parts_of_speech: ["Godan verb with 'ku' ending", 'Transitive verb'],
                  tags: ['Usually written using kana alone'],
                },
              ],
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    );

    const matches = await lookupWordMatches('しごく', 'しごかれてた', {
      context: {
        sentence: '部活でしごかれてたね',
        pos: '動詞',
        posDetail: '自立',
        conjugatedType: '五段・カ行イ音便',
        prevSurface: 'で',
        nextSurface: 'ね',
      },
    });

    expect(matches).toHaveLength(2);
    expect(matches[0].word).toBe('扱く');
    expect(matches[0].usuallyKana).toBe(true);
    expect(matches[1].word).toBe('至極');
  });

  it('returns separate homophone entries from local Yomitan dicts and ranks them by context', async () => {
    const zipBytes = zipSync({
      'index.json': strToU8(
        JSON.stringify({
          title: 'JMdict Local Test',
          revision: '2026.01.01',
          format: 3,
        })
      ),
      'term_bank_1.json': strToU8(
        JSON.stringify([
          ['至極', 'しごく', 'adv adj-na n', '', 200, ['quite; very; extremely'], 1, 'P'],
          ['扱く', 'しごく', 'v5k vt uk', 'v5', 20, ['to train hard; to put through the wringer'], 2, ''],
        ])
      ),
    });

    await importYomitanZip(zipBytes);

    // Raw Yomitan matches keep 至極 and 扱く separate (not merged into one entry)
    const rawYomitan = await lookupYomitanMatches('しごく');
    expect(rawYomitan).toHaveLength(2);
    expect(rawYomitan.map((e) => e.word)).toEqual(['至極', '扱く']);

    // Context-ranked lookup puts 扱く #1 for しごかれてたね without touching network
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const rankedVerb = await lookupWordMatches('しごく', 'しごかれてた', {
      context: { pos: '動詞', conjugatedType: '五段・カ行イ音便' },
    });
    expect(rankedVerb.map((e) => e.word)).toEqual(['扱く', '至極']);

    // And puts 至極 #1 for adverbial しごく当然だ
    const rankedAdv = await lookupWordMatches('しごく', 'しごく', {
      context: { pos: '副詞', nextSurface: '当然' },
    });
    expect(rankedAdv.map((e) => e.word)).toEqual(['至極', '扱く']);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
