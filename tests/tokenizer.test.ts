import { describe, expect, it } from 'vitest';
import { findCandidateCompounds, tokenizeJapanese } from '../src/core/tokenizer';
import type { VocabEntry } from '../src/types';

describe('tokenizeJapanese', () => {
  it('tokenizes Japanese sentences and identifies kanji, readings, and particles', () => {
    const tokens = tokenizeJapanese('今日は映画を見た。');
    const surfaces = tokens.map((t) => t.surface);

    expect(surfaces).toContain('今日');
    expect(surfaces).toContain('映画');

    const kyou = tokens.find((t) => t.surface === '今日');
    expect(kyou?.hasKanji).toBe(true);
    expect(kyou?.reading).toBe('きょう');
    expect(kyou?.status).toBe('unknown');

    const wa = tokens.find((t) => t.surface === 'は');
    expect(wa?.status).toBe('ignored');
  });

  it('applies user vocab status to known and learning words', () => {
    const vocab: Record<string, VocabEntry> = {
      映画: {
        word: '映画',
        reading: 'えいが',
        meaning: 'movie',
        status: 'known',
        encounters: 5,
        firstSeenAt: 1,
        updatedAt: 2,
      },
      見る: {
        word: '見る',
        reading: 'みる',
        meaning: 'to see',
        status: 'learning',
        encounters: 2,
        firstSeenAt: 1,
        updatedAt: 2,
      },
    };

    const tokens = tokenizeJapanese('映画を見た', vocab);
    expect(tokens.find((t) => t.baseForm === '映画')?.status).toBe('known');
    expect(tokens.find((t) => t.baseForm === '見る')?.status).toBe('learning');
  });

  it('merges compounds ONLY when verified in the dictionary, never blindly', () => {
    // Before dictionary verification: 廃 and 課金 remain separate, and 廃課金 is surfaced as a candidate to verify
    const unverified = tokenizeJapanese('彼は廃課金だよ。');
    expect(unverified.map((t) => t.surface)).not.toContain('廃課金');
    expect(findCandidateCompounds(unverified)).toContain('廃課金');

    // Non-words like 大映画 are NOT blindly merged
    const nonWord = tokenizeJapanese('大映画を見る');
    expect(nonWord.map((t) => t.surface)).not.toContain('大映画');

    // Once JMdict/Jisho confirms 廃課金 is a real word, it merges cleanly (without gluing だ)
    const verified = tokenizeJapanese('彼は廃課金だよ。', {}, {}, new Set(['廃課金']));
    expect(verified.map((t) => t.surface)).toContain('廃課金');
    expect(verified.map((t) => t.surface)).not.toContain('廃課金だ');

    // Compound verbs with okurigana (e.g. 見+定める -> 見定める, 見+定めた -> 見定めた) are surfaced as candidates
    const splitVerbTokens = [
      { surface: '見', baseForm: '見', isWord: true, hasKanji: true, status: 'unknown' as const },
      { surface: '定める', baseForm: '定める', isWord: true, hasKanji: true, status: 'unknown' as const },
    ];
    expect(findCandidateCompounds(splitVerbTokens)).toContain('見定める');

    const verifiedVerb = tokenizeJapanese('相手を見定める。', {}, {}, new Set(['見定める']));
    expect(verifiedVerb.map((t) => t.surface)).toContain('見定める');

    const verifiedPastVerb = tokenizeJapanese('相手を見定めた。', {}, {}, new Set(['見定める']));
    expect(verifiedPastVerb.map((t) => t.surface)).toContain('見定めた');
  });

  it('surfaces chained proverbs (藪をつついて蛇を出す) and all-kana expressions as candidates', () => {
    // Particle-chained proverb: W を V-te W を V — the full 11-char expression is the TOP candidate
    const proverbTokens = [
      { surface: '藪', baseForm: '藪', isWord: true, hasKanji: true, status: 'unknown' as const },
      { surface: 'を', baseForm: 'を', isWord: true, hasKanji: false, status: 'ignored' as const },
      { surface: 'つついて', baseForm: 'つつく', isWord: true, hasKanji: false, status: 'unknown' as const },
      { surface: '蛇', baseForm: '蛇', isWord: true, hasKanji: true, status: 'unknown' as const },
      { surface: 'を', baseForm: 'を', isWord: true, hasKanji: false, status: 'ignored' as const },
      { surface: '出す', baseForm: '出す', isWord: true, hasKanji: true, status: 'unknown' as const },
    ];
    const proverbCandidates = findCandidateCompounds(proverbTokens);
    expect(proverbCandidates[0]).toBe('藪をつついて蛇を出す');
    expect(proverbCandidates).toContain('藪をつついて蛇を出す');

    // Conjugated tail: 藪をつついて蛇を出した -> candidate 藪をつついて蛇を出す
    expect(
      findCandidateCompounds([
        ...proverbTokens.slice(0, 5),
        { surface: '出した', baseForm: '出す', isWord: true, hasKanji: true, status: 'unknown' as const },
      ])
    ).toContain('藪をつついて蛇を出す');

    // All-kana expressions (e.g. きをそらす written without kanji) are candidates too
    const kanaTokens = [
      { surface: 'き', baseForm: 'くる', isWord: true, hasKanji: false, status: 'unknown' as const },
      { surface: 'を', baseForm: 'を', isWord: true, hasKanji: false, status: 'ignored' as const },
      { surface: 'そらす', baseForm: 'そらす', isWord: true, hasKanji: false, status: 'unknown' as const },
    ];
    expect(findCandidateCompounds(kanaTokens)).toContain('きをそらす');
  });

  it('recognizes known status across kanji and hiragana equivalents (できる <-> 出来る)', () => {
    const knownKana: Record<string, VocabEntry> = {
      できる: {
        word: 'できる',
        reading: 'できる',
        meaning: 'to be able to do',
        status: 'known',
        encounters: 3,
        firstSeenAt: 1,
        updatedAt: 2,
      },
    };
    const kanjiTokens = tokenizeJapanese('それは出来るよ。出来た！', knownKana);
    expect(kanjiTokens.find((t) => t.surface === '出来る')?.status).toBe('known');
    expect(kanjiTokens.find((t) => t.surface === '出来た')?.status).toBe('known');

    const knownKanji: Record<string, VocabEntry> = {
      出来る: {
        word: '出来る',
        reading: 'できる',
        meaning: 'to be able to do',
        status: 'known',
        encounters: 3,
        firstSeenAt: 1,
        updatedAt: 2,
      },
      可愛い: {
        word: '可愛い',
        reading: 'かわいい',
        meaning: 'cute',
        status: 'known',
        encounters: 2,
        firstSeenAt: 1,
        updatedAt: 2,
      },
    };
    const kanaTokens = tokenizeJapanese('できた！かわいいね', knownKanji);
    expect(kanaTokens.find((t) => t.surface === 'できた')?.status).toBe('known');
    expect(kanaTokens.find((t) => t.surface === 'かわいい')?.status).toBe('known');
  });

  it('keeps chained verb conjugations and godan -gu past/te forms as single tokens', () => {
    const tokens = tokenizeJapanese('すぐに飽きられたら困るよ。');
    expect(tokens.map((t) => t.surface)).toContain('飽きられたら');

    const kaseida = tokenizeJapanese('お金を稼いだ。海で泳いで帰った。');
    expect(kaseida.map((t) => t.surface)).toContain('稼いだ');
    expect(kaseida.map((t) => t.surface)).toContain('泳いで');

    const colloquial = tokenizeJapanese('今すぐさらっちまおう！やっちまった。行っちゃおう。');
    expect(colloquial.map((t) => t.surface)).toContain('さらっちまおう');
    expect(colloquial.map((t) => t.surface)).toContain('やっちまった');
    expect(colloquial.map((t) => t.surface)).toContain('行っちゃおう');
  });

  it('prevents kanji homophone collisions (橋 vs 箸, 熱い vs 厚い) while propagating Anki leech & interval metadata', () => {
    const vocab: Record<string, VocabEntry> = {
      橋: {
        word: '橋',
        reading: 'はし',
        meaning: 'bridge',
        status: 'known',
        encounters: 4,
        firstSeenAt: 1,
        updatedAt: 2,
        ankiInterval: 30,
      },
      熱い: {
        word: '熱い',
        reading: 'あつい',
        meaning: 'hot',
        status: 'learning',
        encounters: 2,
        firstSeenAt: 1,
        updatedAt: 2,
        isLeech: true,
        ankiInterval: 2,
        ankiLapses: 4,
      },
    };
    const readings: Record<string, string> = {
      橋: 'はし',
      箸: 'はし',
      熱い: 'あつい',
      厚い: 'あつい',
    };

    const tokens = tokenizeJapanese('橋と箸。熱い本と厚い本。', vocab, readings);
    const hashiBridge = tokens.find((t) => t.surface === '橋');
    const hashiChopsticks = tokens.find((t) => t.surface === '箸');
    const atsuiHot = tokens.find((t) => t.surface === '熱い');
    const atsuiThick = tokens.find((t) => t.surface === '厚い');

    expect(hashiBridge?.status).toBe('known');
    expect(hashiBridge?.ankiInterval).toBe(30);
    expect(hashiChopsticks?.status).toBe('unknown');
    expect(hashiChopsticks?.ankiInterval).toBeUndefined();

    expect(atsuiHot?.status).toBe('learning');
    expect(atsuiHot?.isLeech).toBe(true);
    expect(atsuiHot?.ankiInterval).toBe(2);
    expect(atsuiThick?.status).toBe('unknown');
    expect(atsuiThick?.isLeech).toBeUndefined();
  });

  it('keeps small yōon kana attached and merges reduplicated kana onomatopoeia (わしゃわしゃできる)', () => {
    const tokens = tokenizeJapanese('わしゃわしゃできる');
    expect(tokens.map((t) => t.surface)).toEqual(['わしゃわしゃ', 'できる']);
    expect(tokens[0].baseForm).toBe('わしゃわしゃ');
    expect(tokens[1].baseForm).toBe('できる');
  });
});
