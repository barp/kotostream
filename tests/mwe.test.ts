import { beforeAll, describe, expect, it } from 'vitest';
import { analyzeWithMeCab, getMeCabTokenizer } from '../src/background/mecab';
import { buildTokensFromMorphemes } from '../src/core/mecab-tokenizer';
import { analyzeCueDifficulty, mergeMweTokens, MWE_PATTERNS } from '../src/core/mwe';
import { buildReadingIndex, findVocabEntry, tokenizeJapanese } from '../src/core/tokenizer';
import type { Token, VocabEntry } from '../src/types';

function makeVocab(
  word: string,
  reading: string,
  status: VocabEntry['status'] = 'known',
  extra: Partial<VocabEntry> = {}
): VocabEntry {
  return {
    word,
    reading,
    meaning: `${word} gloss`,
    status,
    encounters: 3,
    firstSeenAt: 1,
    updatedAt: 2,
    ...extra,
  };
}

describe('MWE_PATTERNS dictionary integrity', () => {
  it('contains at least 120 curated MWE & JLPT N5-N1 patterns with complete metadata', () => {
    expect(MWE_PATTERNS.length).toBeGreaterThanOrEqual(120);

    const seen = new Set<string>();
    for (const def of MWE_PATTERNS) {
      expect(def.baseForm.length).toBeGreaterThanOrEqual(2);
      expect(def.reading.length).toBeGreaterThanOrEqual(2);
      expect(def.meaning.length).toBeGreaterThan(0);
      expect(['N5', 'N4', 'N3', 'N2', 'N1']).toContain(def.jlpt);
      expect(seen.has(def.baseForm)).toBe(false);
      seen.add(def.baseForm);
    }
  });
});

describe('mergeMweTokens with MeCab and fallback tokenization', () => {
  beforeAll(async () => {
    await getMeCabTokenizer();
  }, 15000);

  it('merges canonical MeCab-split MWEs (わけにはいかない, 気が置けない, に違いない, かもしれない, ざるを得ない)', async () => {
    const cases: Array<{ line: string; expectedSurface: string; expectedBase: string; jlpt: string }> = [
      {
        line: 'ここで諦めるわけにはいかない。',
        expectedSurface: 'わけにはいかない',
        expectedBase: 'わけにはいかない',
        jlpt: 'N2',
      },
      {
        line: 'ここで諦めるわけにはいきません。',
        expectedSurface: 'わけにはいきません',
        expectedBase: 'わけにはいかない',
        jlpt: 'N2',
      },
      {
        line: '彼とは気が置けない関係だ。',
        expectedSurface: '気が置けない',
        expectedBase: '気が置けない',
        jlpt: 'N1',
      },
      {
        line: '犯人は彼に違いない。',
        expectedSurface: 'に違いない',
        expectedBase: 'に違いない',
        jlpt: 'N3',
      },
      {
        line: '明日は雨が降るかもしれない。',
        expectedSurface: 'かもしれない',
        expectedBase: 'かもしれない',
        jlpt: 'N4',
      },
      {
        line: '明日は雨が降るかもしれません。',
        expectedSurface: 'かもしれません',
        expectedBase: 'かもしれない',
        jlpt: 'N4',
      },
      {
        line: '引き受けざるを得ない。',
        expectedSurface: 'ざるを得ない',
        expectedBase: 'ざるを得ない',
        jlpt: 'N2',
      },
      {
        line: '雨にもかかわらず出発した。',
        expectedSurface: 'にもかかわらず',
        expectedBase: 'にもかかわらず',
        jlpt: 'N2',
      },
      {
        line: '彼に決まっているよ。',
        expectedSurface: 'に決まっている',
        expectedBase: 'に決まっている',
        jlpt: 'N3',
      },
      {
        line: 'ようやく手に入れた。',
        expectedSurface: '手に入れた',
        expectedBase: '手に入れる',
        jlpt: 'N3',
      },
      {
        line: 'ギリギリ間に合った。',
        expectedSurface: '間に合った',
        expectedBase: '間に合う',
        jlpt: 'N4',
      },
    ];

    for (const c of cases) {
      const morphemes = await analyzeWithMeCab(c.line);
      const tokens = buildTokensFromMorphemes(morphemes);
      const mwe = tokens.find((t) => t.surface === c.expectedSurface);
      expect(mwe, `Expected MWE "${c.expectedSurface}" in "${c.line}"`).toBeDefined();
      expect(mwe?.isMwe).toBe(true);
      expect(mwe?.baseForm).toBe(c.expectedBase);
      expect(mwe?.mweJlpt).toBe(c.jlpt);
      expect(mwe?.mweMeaning).toBeTruthy();
      expect(mwe?.isWord).toBe(true);
    }
  });

  it('prefers longest matching MWE span (e.g. というわけではない over というわけ / わけではない)', async () => {
    const m = await analyzeWithMeCab('行きたくないというわけではない。');
    const tokens = buildTokensFromMorphemes(m);
    const hit = tokens.find((t) => t.isMwe);
    expect(hit?.surface).toBe('というわけではない');
    expect(hit?.baseForm).toBe('というわけではない');

    // ようにしている beats ようにする
    const mHabit = await analyzeWithMeCab('毎日走るようにしている。');
    const habitTokens = buildTokensFromMorphemes(mHabit);
    const habitHit = habitTokens.find((t) => t.isMwe);
    expect(habitHit?.surface).toBe('ようにしている');
    expect(habitHit?.baseForm).toBe('ようにしている');
  });

  it('merges MWEs in fallback tokenizeJapanese as well', () => {
    const tokens = tokenizeJapanese('ここで諦めるわけにはいかない。');
    const mwe = tokens.find((t) => t.isMwe);
    expect(mwe?.surface).toBe('わけにはいかない');
    expect(mwe?.baseForm).toBe('わけにはいかない');
    expect(mwe?.mweJlpt).toBe('N2');

    const kamo = tokenizeJapanese('雨が降るかもしれない。');
    expect(kamo.find((t) => t.isMwe)?.baseForm).toBe('かもしれない');
  });

  it('resolves VocabEntry status, isLeech, and ankiInterval from canonical MWE baseForm', async () => {
    const vocab: Record<string, VocabEntry> = {
      わけにはいかない: makeVocab('わけにはいかない', 'わけにはいかない', 'learning', {
        isLeech: true,
        ankiInterval: 4,
        ankiLapses: 3,
      }),
      気が置けない: makeVocab('気が置けない', 'きがおけない', 'known', {
        ankiInterval: 45,
      }),
    };

    const m1 = await analyzeWithMeCab('そんなことするわけにはいきません。');
    const t1 = buildTokensFromMorphemes(m1, vocab);
    const wake = t1.find((t) => t.baseForm === 'わけにはいかない');
    expect(wake?.isMwe).toBe(true);
    expect(wake?.surface).toBe('わけにはいきません');
    expect(wake?.status).toBe('learning');
    expect(wake?.isLeech).toBe(true);
    expect(wake?.ankiInterval).toBe(4);

    const m2 = await analyzeWithMeCab('彼とは気が置けない仲だ。');
    const t2 = buildTokensFromMorphemes(m2, vocab);
    const ki = t2.find((t) => t.baseForm === '気が置けない');
    expect(ki?.isMwe).toBe(true);
    expect(ki?.status).toBe('known');
    expect(ki?.ankiInterval).toBe(45);
    expect(ki?.reading).toBe('きがおけない');
  });

  it('processes 450 tokenized cues in well under 20ms', () => {
    const sampleCue: Token[] = [
      { surface: '彼', baseForm: '彼', reading: 'かれ', isWord: true, hasKanji: true, status: 'known' },
      { surface: 'は', baseForm: 'は', isWord: true, hasKanji: false, status: 'ignored' },
      { surface: '諦める', baseForm: '諦める', reading: 'あきらめる', isWord: true, hasKanji: true, status: 'known' },
      { surface: 'わけ', baseForm: 'わけ', isWord: true, hasKanji: false, status: 'unknown' },
      { surface: 'に', baseForm: 'に', isWord: true, hasKanji: false, status: 'ignored' },
      { surface: 'は', baseForm: 'は', isWord: true, hasKanji: false, status: 'ignored' },
      { surface: 'いかない', baseForm: 'いく', isWord: true, hasKanji: false, status: 'known' },
      { surface: '。', baseForm: '。', isWord: false, hasKanji: false, status: 'ignored' },
    ];
    const vocab: Record<string, VocabEntry> = {
      わけにはいかない: makeVocab('わけにはいかない', 'わけにはいかない', 'known'),
    };
    const readingIndex = buildReadingIndex(vocab);

    const start = performance.now();
    for (let i = 0; i < 450; i++) {
      const merged = mergeMweTokens(sampleCue, vocab, readingIndex);
      expect(merged.length).toBe(5);
    }
    const elapsedMs = performance.now() - start;
    expect(elapsedMs).toBeLessThan(20);
  });
});

describe('analyzeCueDifficulty', () => {
  const tok = (
    surface: string,
    status: Token['status'],
    extra: Partial<Token> = {}
  ): Token => ({
    surface,
    baseForm: extra.baseForm ?? surface,
    isWord: extra.isWord ?? true,
    hasKanji: extra.hasKanji ?? false,
    status,
    ...extra,
  });

  it('classifies empty cues (punctuation or ignored particles only)', () => {
    expect(analyzeCueDifficulty([]).kind).toBe('empty');
    const punctOnly = analyzeCueDifficulty([
      tok('「', 'ignored', { isWord: false }),
      tok('は', 'ignored'),
      tok('」', 'ignored', { isWord: false }),
    ]);
    expect(punctOnly.kind).toBe('empty');
    expect(punctOnly.totalWords).toBe(0);
    expect(punctOnly.knownWords).toBe(0);
    expect(punctOnly.knownRatio).toBe(0);
    expect(punctOnly.oneTargetToken).toBeUndefined();
  });

  it('classifies i+0 cues when zero unknown words remain', () => {
    const diff = analyzeCueDifficulty([
      tok('今日', 'known', { hasKanji: true }),
      tok('は', 'ignored'),
      tok('映画', 'known', { hasKanji: true }),
      tok('を', 'ignored'),
      tok('見た', 'known', { baseForm: '見る', hasKanji: true }),
      tok('。', 'ignored', { isWord: false }),
    ]);
    expect(diff.kind).toBe('i+0');
    expect(diff.totalWords).toBe(3);
    expect(diff.knownWords).toBe(3);
    expect(diff.knownRatio).toBe(1);
    expect(diff.unknownTokens).toHaveLength(0);
    expect(diff.oneTargetToken).toBeUndefined();
  });

  it('classifies 1T cues and deduplicates repeated unknown words by baseForm', () => {
    const diff = analyzeCueDifficulty([
      tok('今日', 'known', { hasKanji: true }),
      tok('は', 'ignored'),
      tok('猫', 'unknown', { hasKanji: true }),
      tok('が', 'ignored'),
      tok('猫', 'unknown', { hasKanji: true }),
      tok('を', 'ignored'),
      tok('見た', 'known', { baseForm: '見る', hasKanji: true }),
    ]);
    expect(diff.kind).toBe('1T');
    expect(diff.unknownTokens).toHaveLength(1);
    expect(diff.oneTargetToken?.baseForm).toBe('猫');
    expect(diff.totalWords).toBe(4);
    expect(diff.knownWords).toBe(2);
    expect(diff.knownRatio).toBe(0.5);
  });

  it('classifies i+N cues when 2+ unique unknown words exist and extracts leechTokens', () => {
    const diff = analyzeCueDifficulty([
      tok('謎', 'unknown', { hasKanji: true }),
      tok('の', 'ignored'),
      tok('組織', 'unknown', { hasKanji: true }),
      tok('を', 'ignored'),
      tok('調べる', 'learning', { hasKanji: true, isLeech: true, ankiInterval: 1 }),
      tok('調べた', 'learning', { baseForm: '調べる', hasKanji: true, isLeech: true, ankiInterval: 1 }),
      tok('記憶', 'known', { hasKanji: true, isLeech: true, ankiInterval: 5 }),
    ]);
    expect(diff.kind).toBe('i+N');
    expect(diff.unknownTokens.map((t) => t.baseForm)).toEqual(['謎', '組織']);
    expect(diff.oneTargetToken).toBeUndefined();
    expect(diff.learningTokens.map((t) => t.baseForm)).toEqual(['調べる']);
    expect(diff.leechTokens.map((t) => t.baseForm)).toEqual(['調べる', '記憶']);
  });
});

describe('(lemma, reading) homophone non-collision', () => {
  it('never collides different kanji homophones (橋 vs 箸 vs 端, 熱い vs 厚い, 帰る vs 変える)', () => {
    const vocab: Record<string, VocabEntry> = {
      橋: makeVocab('橋', 'はし', 'known'),
      熱い: makeVocab('熱い', 'あつい', 'known'),
      帰る: makeVocab('帰る', 'かえる', 'known'),
    };
    const index = buildReadingIndex(vocab);

    // Exact matches work
    expect(findVocabEntry(['橋'], 'はし', vocab, index)?.entry.word).toBe('橋');
    expect(findVocabEntry(['熱い'], 'あつい', vocab, index)?.entry.word).toBe('熱い');
    expect(findVocabEntry(['帰る'], 'かえる', vocab, index)?.entry.word).toBe('帰る');

    // Different kanji words with the same reading MUST NOT collide (both with & without readingIndex)
    expect(findVocabEntry(['箸'], 'はし', vocab, index)).toBeNull();
    expect(findVocabEntry(['端'], 'はし', vocab, index)).toBeNull();
    expect(findVocabEntry(['箸'], 'はし', vocab)).toBeNull();
    expect(findVocabEntry(['厚い'], 'あつい', vocab, index)).toBeNull();
    expect(findVocabEntry(['変えた', '変える'], 'かえる', vocab, index)).toBeNull();
    expect(findVocabEntry(['変えた', '変える'], 'かえる', vocab)).toBeNull();
  });

  it('preserves bidirectional kana <-> kanji equivalence (できる <-> 出来る / 出来た)', () => {
    const knownKana: Record<string, VocabEntry> = {
      できる: makeVocab('できる', 'できる', 'known'),
    };
    const kanaIndex = buildReadingIndex(knownKana);
    expect(findVocabEntry(['出来る'], 'できる', knownKana, kanaIndex)?.entry.status).toBe('known');
    expect(findVocabEntry(['出来た', '出来る'], 'できる', knownKana, kanaIndex)?.entry.status).toBe('known');

    const knownKanji: Record<string, VocabEntry> = {
      出来る: makeVocab('出来る', 'できる', 'known'),
    };
    const kanjiIndex = buildReadingIndex(knownKanji);
    expect(findVocabEntry(['できた', 'できる'], undefined, knownKanji, kanjiIndex)?.entry.status).toBe('known');
    expect(findVocabEntry(['できる'], 'できる', knownKanji, kanjiIndex)?.entry.status).toBe('known');
  });

  it('keeps homophone buckets intact when multiple homophones exist in vocabMap', () => {
    const vocab: Record<string, VocabEntry> = {
      橋: makeVocab('橋', 'はし', 'known'),
      箸: makeVocab('箸', 'はし', 'learning'),
      端: makeVocab('端', 'はし', 'unknown'),
    };
    const index = buildReadingIndex(vocab);
    expect(index.get('はし')).toHaveLength(3);

    expect(findVocabEntry(['橋'], 'はし', vocab, index)?.entry.status).toBe('known');
    expect(findVocabEntry(['箸'], 'はし', vocab, index)?.entry.status).toBe('learning');
    expect(findVocabEntry(['端'], 'はし', vocab, index)?.entry.status).toBe('unknown');
  });
});
