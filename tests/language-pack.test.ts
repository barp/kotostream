import { describe, expect, it } from 'vitest';
import {
  detectDominantLanguage,
  getLanguagePack,
  LANGUAGE_PACKS,
  stripKoreanParticle,
  tokenizeForLanguage,
} from '../src/core/language-pack';
import type { VocabEntry } from '../src/types';

function makeVocab(
  word: string,
  status: VocabEntry['status'],
  extra: Partial<VocabEntry> = {}
): VocabEntry {
  return {
    word,
    reading: extra.reading ?? '',
    meaning: extra.meaning ?? 'test meaning',
    status,
    encounters: 3,
    firstSeenAt: 1,
    updatedAt: 2,
    ...extra,
  };
}

describe('LANGUAGE_PACKS & getLanguagePack', () => {
  it('defaults to Japanese and exposes metadata for ja, ko, and zh', () => {
    expect(getLanguagePack().id).toBe('ja');
    expect(getLanguagePack(undefined).id).toBe('ja');

    expect(LANGUAGE_PACKS.ja.supportsFurigana).toBe(true);
    expect(LANGUAGE_PACKS.ja.iso639).toBe('ja');

    expect(LANGUAGE_PACKS.ko.supportsFurigana).toBe(false);
    expect(LANGUAGE_PACKS.ko.iso639).toBe('ko');

    expect(LANGUAGE_PACKS.zh.supportsFurigana).toBe(false);
    expect(LANGUAGE_PACKS.zh.iso639).toBe('zh');
  });

  it('detects target scripts accurately per language pack', () => {
    expect(LANGUAGE_PACKS.ja.hasTargetScript('今日は映画を見た')).toBe(true);
    expect(LANGUAGE_PACKS.ja.hasTargetScript('カタカナ')).toBe(true);
    expect(LANGUAGE_PACKS.ja.hasTargetScript('안녕하세요')).toBe(false);
    expect(LANGUAGE_PACKS.ja.hasTargetScript('Hello 123')).toBe(false);

    expect(LANGUAGE_PACKS.ko.hasTargetScript('학교에서 공부해요')).toBe(true);
    expect(LANGUAGE_PACKS.ko.hasTargetScript('ㅋㅋㅋ')).toBe(true);
    expect(LANGUAGE_PACKS.ko.hasTargetScript('今日は映画を見た')).toBe(false);
    expect(LANGUAGE_PACKS.ko.hasTargetScript('我今天去图书馆看书')).toBe(false);

    expect(LANGUAGE_PACKS.zh.hasTargetScript('我今天去图书馆看书。')).toBe(true);
    expect(LANGUAGE_PACKS.zh.hasTargetScript('ありがとう')).toBe(false);
    expect(LANGUAGE_PACKS.zh.hasTargetScript('한국어')).toBe(false);
    expect(LANGUAGE_PACKS.zh.hasTargetScript('English only')).toBe(false);
  });
});

describe('detectDominantLanguage', () => {
  it('identifies Japanese, Korean, and Mandarin sentences', () => {
    expect(detectDominantLanguage('今日は映画を見た。')).toBe('ja');
    expect(detectDominantLanguage('ありがとう！')).toBe('ja');
    expect(detectDominantLanguage('오늘 학교에서 친구를 만났어요.')).toBe('ko');
    expect(detectDominantLanguage('韓國에서 공부해요')).toBe('ko');
    expect(detectDominantLanguage('我今天去图书馆看书。')).toBe('zh');
    expect(detectDominantLanguage('Hello world 123')).toBe('ja');
    expect(detectDominantLanguage('')).toBe('ja');
  });
});

describe('stripKoreanParticle', () => {
  it('strips compound and single Korean particles longest-first while keeping stem length >= 1', () => {
    expect(stripKoreanParticle('학교에서')).toBe('학교');
    expect(stripKoreanParticle('학교에서는')).toBe('학교');
    expect(stripKoreanParticle('서울으로부터')).toBe('서울');
    expect(stripKoreanParticle('친구에게서')).toBe('친구');
    expect(stripKoreanParticle('집에')).toBe('집');
    expect(stripKoreanParticle('사과를')).toBe('사과');
    expect(stripKoreanParticle('은')).toBe('은');
    expect(stripKoreanParticle('집')).toBe('집');
  });
});

describe('tokenizeForLanguage', () => {
  it('delegates Japanese tokenization (default and explicit ja) with MWE and homophone safety', () => {
    const vocab: Record<string, VocabEntry> = {
      橋: makeVocab('橋', 'known', { reading: 'はし', ankiInterval: 30 }),
      映画: makeVocab('映画', 'learning', { reading: 'えいが', isLeech: true, ankiInterval: 2 }),
    };
    const readings: Record<string, string> = { 橋: 'はし', 箸: 'はし' };

    const defaultTokens = tokenizeForLanguage('橋と箸。映画を見る。', undefined, vocab, readings);
    const jaTokens = tokenizeForLanguage('橋と箸。映画を見る。', 'ja', vocab, readings);
    expect(defaultTokens).toEqual(jaTokens);

    expect(jaTokens.find((t) => t.surface === '橋')?.status).toBe('known');
    expect(jaTokens.find((t) => t.surface === '橋')?.ankiInterval).toBe(30);
    expect(jaTokens.find((t) => t.surface === '箸')?.status).toBe('unknown');

    const eiga = jaTokens.find((t) => t.surface === '映画');
    expect(eiga?.status).toBe('learning');
    expect(eiga?.isLeech).toBe(true);
    expect(eiga?.ankiInterval).toBe(2);

    // MWE support from tokenizeJapanese is preserved
    const mweTokens = tokenizeForLanguage('行くわけにはいかない。', 'ja');
    expect(mweTokens.some((t) => t.isMwe && t.baseForm === 'わけにはいかない')).toBe(true);
  });

  it('tokenizes Korean cleanly, strips particles against vocabMap, preserves exact matches and Anki metadata', () => {
    const vocab: Record<string, VocabEntry> = {
      학교: makeVocab('학교', 'known', {
        reading: 'hakgyo',
        meaning: 'school',
        ankiInterval: 45,
      }),
      친구: makeVocab('친구', 'learning', {
        meaning: 'friend',
        isLeech: true,
        ankiInterval: 1,
      }),
      고양이: makeVocab('고양이', 'known', {
        meaning: 'cat',
        ankiInterval: 14,
      }),
    };

    const sentence = '오늘 학교에서 친구를 만났고 고양이 봤어요!';
    const tokens = tokenizeForLanguage(sentence, 'ko', vocab);

    // Reconstructs exact original text
    expect(tokens.map((t) => t.surface).join('')).toBe(sentence);

    // Punctuation and whitespace are non-words
    expect(tokens.find((t) => t.surface === ' ')?.isWord).toBe(false);
    expect(tokens.find((t) => t.surface === '!')?.isWord).toBe(false);
    expect(tokens.find((t) => t.surface === '!')?.status).toBe('ignored');

    // Particle stripping: 학교에서 -> 학교 matches vocabMap['학교']
    const school = tokens.find((t) => t.surface === '학교에서');
    expect(school?.isWord).toBe(true);
    expect(school?.hasKanji).toBe(false);
    expect(school?.baseForm).toBe('학교');
    expect(school?.status).toBe('known');
    expect(school?.ankiInterval).toBe(45);

    // Particle stripping + leech metadata: 친구를 -> 친구
    const friend = tokens.find((t) => t.surface === '친구를');
    expect(friend?.baseForm).toBe('친구');
    expect(friend?.status).toBe('learning');
    expect(friend?.isLeech).toBe(true);
    expect(friend?.ankiInterval).toBe(1);

    // Exact match checked BEFORE stripping: 고양이 ends with 이, but matches vocabMap['고양이'] intact
    const cat = tokens.find((t) => t.surface === '고양이');
    expect(cat?.baseForm).toBe('고양이');
    expect(cat?.status).toBe('known');
    expect(cat?.ankiInterval).toBe(14);

    // Unknown word remains unknown
    const today = tokens.find((t) => t.surface === '오늘');
    expect(today?.isWord).toBe(true);
    expect(today?.status).toBe('unknown');
  });

  it('prefers exact surface in vocabMap over stripped stem in Korean', () => {
    const vocab: Record<string, VocabEntry> = {
      학교: makeVocab('학교', 'unknown'),
      학교에서: makeVocab('학교에서', 'known', { ankiInterval: 21 }),
    };
    const tokens = tokenizeForLanguage('학교에서', 'ko', vocab);
    expect(tokens).toHaveLength(1);
    expect(tokens[0].baseForm).toBe('학교에서');
    expect(tokens[0].status).toBe('known');
    expect(tokens[0].ankiInterval).toBe(21);
  });

  it('tokenizes Mandarin Chinese with Intl.Segmenter and matches vocabMap metadata', () => {
    const vocab: Record<string, VocabEntry> = {
      今天: makeVocab('今天', 'known', { reading: 'jīntiān', meaning: 'today', ankiInterval: 60 }),
      图书馆: makeVocab('图书馆', 'learning', {
        reading: 'túshūguǎn',
        meaning: 'library',
        isLeech: true,
        ankiInterval: 3,
      }),
      看书: makeVocab('看书', 'known', { reading: 'kànshū', meaning: 'to read books' }),
    };

    const sentence = '我今天去图书馆看书。';
    const tokens = tokenizeForLanguage(sentence, 'zh', vocab);

    expect(tokens.map((t) => t.surface).join('')).toBe(sentence);

    const today = tokens.find((t) => t.surface === '今天');
    expect(today?.isWord).toBe(true);
    expect(today?.hasKanji).toBe(true);
    expect(today?.status).toBe('known');
    expect(today?.ankiInterval).toBe(60);

    const library = tokens.find((t) => t.surface === '图书馆');
    expect(library?.isWord).toBe(true);
    expect(library?.hasKanji).toBe(true);
    expect(library?.status).toBe('learning');
    expect(library?.isLeech).toBe(true);
    expect(library?.ankiInterval).toBe(3);

    const readBooks = tokens.find((t) => t.surface === '看书');
    expect(readBooks?.isWord).toBe(true);
    expect(readBooks?.status).toBe('known');

    const period = tokens.find((t) => t.surface === '。');
    expect(period?.isWord).toBe(false);
    expect(period?.hasKanji).toBe(false);
    expect(period?.status).toBe('ignored');
  });

  it('falls back safely when Intl.Segmenter is unavailable for Mandarin', () => {
    const originalSegmenter = Intl.Segmenter;
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (Intl as any).Segmenter = undefined;
      const vocab: Record<string, VocabEntry> = {
        今天: makeVocab('今天', 'known', { ankiInterval: 10 }),
      };
      const tokens = tokenizeForLanguage('我今天去。', 'zh', vocab);
      expect(tokens.map((t) => t.surface).join('')).toBe('我今天去。');
      const today = tokens.find((t) => t.surface === '今天');
      expect(today?.isWord).toBe(true);
      expect(today?.hasKanji).toBe(true);
      expect(today?.status).toBe('known');
      expect(today?.ankiInterval).toBe(10);
      expect(tokens.find((t) => t.surface === '。')?.isWord).toBe(false);
    } finally {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (Intl as any).Segmenter = originalSegmenter;
    }
  });
});
