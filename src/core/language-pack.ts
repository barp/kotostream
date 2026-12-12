import type { TargetLanguage, Token, VocabEntry, WordStatus } from '../types';
import { tokenizeJapanese } from './tokenizer';

export interface LanguagePack {
  id: TargetLanguage;
  displayName: string;
  shortLabel: string;
  iso639: string;
  supportsFurigana: boolean;
  hasTargetScript: (text: string) => boolean;
  tokenize: (
    text: string,
    vocabMap?: Record<string, VocabEntry>,
    readingCache?: Record<string, string>
  ) => Token[];
}

const JA_SCRIPT_REGEX = /[\u3040-\u309F\u30A0-\u30FF\u4E00-\u9FFF]/;
const KO_SCRIPT_REGEX = /[\uAC00-\uD7A3\u1100-\u11FF\u3130-\u318F]/;
const ZH_SCRIPT_REGEX = /[\u4E00-\u9FFF\u3400-\u4DBF]/;

const KANA_GLOBAL_REGEX = /[\u3040-\u309F\u30A0-\u30FF]/g;
const HANGUL_GLOBAL_REGEX = /[\uAC00-\uD7A3\u1100-\u11FF\u3130-\u318F]/g;
const HANZI_GLOBAL_REGEX = /[\u4E00-\u9FFF\u3400-\u4DBF]/g;

const KOREAN_TOKEN_SPLIT_REGEX =
  /([\uAC00-\uD7A3\u1100-\u11FF\u3130-\u318F]+|\s+|[^\uAC00-\uD7A3\u1100-\u11FF\u3130-\u318F\s]+)/g;

const CHINESE_FALLBACK_SPLIT_REGEX =
  /([\u4E00-\u9FFF\u3400-\u4DBF]|\s+|[^\u4E00-\u9FFF\u3400-\u4DBF\s]+)/g;

/**
 * Common Korean postpositional particles/endings ordered strictly longest-first
 * so compound particles (e.g. 에서는, 으로부터) are stripped before 1-char particles.
 */
const KOREAN_PARTICLES: readonly string[] = [
  '으로부터',
  '에서는',
  '에서도',
  '에게서',
  '한테서',
  '까지는',
  '까지도',
  '부터는',
  '부터도',
  '으로는',
  '으로도',
  '에게는',
  '에게도',
  '처럼',
  '보다',
  '에서',
  '에게',
  '한테',
  '으로',
  '까지',
  '부터',
  '이나',
  '라도',
  '마저',
  '조차',
  '밖에',
  '은',
  '는',
  '이',
  '가',
  '을',
  '를',
  '에',
  '로',
  '도',
  '만',
  '와',
  '과',
  '의',
];

let zhSegmenter: Intl.Segmenter | null = null;

function getChineseSegmenter(): Intl.Segmenter | null {
  if (typeof Intl === 'undefined' || typeof Intl.Segmenter !== 'function') {
    return null;
  }
  if (!zhSegmenter) {
    zhSegmenter = new Intl.Segmenter('zh', { granularity: 'word' });
  }
  return zhSegmenter;
}

/**
 * Strips a trailing Korean postpositional particle longest-first when the
 * remaining stem has at least 1 character (e.g. 학교에서 -> 학교, 학교에서는 -> 학교).
 */
export function stripKoreanParticle(surface: string): string {
  if (surface.length <= 1) return surface;
  for (const particle of KOREAN_PARTICLES) {
    if (surface.length > particle.length && surface.endsWith(particle)) {
      return surface.slice(0, surface.length - particle.length);
    }
  }
  return surface;
}

function attachVocabMetadata(token: Token, vocabHit: VocabEntry | undefined): Token {
  if (vocabHit?.isLeech) token.isLeech = true;
  if (vocabHit?.ankiInterval !== undefined) token.ankiInterval = vocabHit.ankiInterval;
  return token;
}

function tokenizeKorean(
  text: string,
  vocabMap: Record<string, VocabEntry> = {},
  readingCache: Record<string, string> = {}
): Token[] {
  if (!text) return [];
  const parts = text.match(KOREAN_TOKEN_SPLIT_REGEX) ?? [];

  return parts.map((segment) => {
    if (!KO_SCRIPT_REGEX.test(segment)) {
      return {
        surface: segment,
        baseForm: segment,
        isWord: false,
        hasKanji: false,
        status: 'ignored' as WordStatus,
      };
    }

    // Check exact surface in vocabMap FIRST before stripping any particle
    let baseForm = segment;
    let vocabHit = vocabMap[segment];

    if (!vocabHit) {
      const stripped = stripKoreanParticle(segment);
      baseForm = stripped;
      vocabHit = vocabMap[stripped];
    }

    const reading =
      vocabHit?.reading || readingCache[segment] || readingCache[baseForm] || undefined;

    const token: Token = {
      surface: segment,
      baseForm,
      reading,
      isWord: true,
      hasKanji: false,
      status: vocabHit ? vocabHit.status : 'unknown',
    };

    return attachVocabMetadata(token, vocabHit);
  });
}

function tokenizeChinese(
  text: string,
  vocabMap: Record<string, VocabEntry> = {},
  readingCache: Record<string, string> = {}
): Token[] {
  if (!text) return [];

  const rawSegments: Array<{ text: string; isWord: boolean }> = [];
  const segmenter = getChineseSegmenter();

  if (segmenter) {
    for (const part of segmenter.segment(text)) {
      const hasHanzi = ZH_SCRIPT_REGEX.test(part.segment);
      rawSegments.push({
        text: part.segment,
        isWord: Boolean(part.isWordLike) && hasHanzi,
      });
    }
  } else {
    const parts = text.match(CHINESE_FALLBACK_SPLIT_REGEX) ?? [];
    for (const part of parts) {
      rawSegments.push({
        text: part,
        isWord: ZH_SCRIPT_REGEX.test(part),
      });
    }
  }

  // Merge adjacent Hanzi segments when the combined form is explicitly tracked in vocabMap
  const merged: Array<{ text: string; isWord: boolean }> = [];
  for (let i = 0; i < rawSegments.length; i++) {
    const cur = rawSegments[i];
    const next = rawSegments[i + 1];
    const next2 = rawSegments[i + 2];

    if (cur.isWord && next?.isWord && next2?.isWord && vocabMap[cur.text + next.text + next2.text]) {
      merged.push({ text: cur.text + next.text + next2.text, isWord: true });
      i += 2;
      continue;
    }

    if (cur.isWord && next?.isWord && vocabMap[cur.text + next.text]) {
      merged.push({ text: cur.text + next.text, isWord: true });
      i += 1;
      continue;
    }

    merged.push(cur);
  }

  return merged.map((item) => {
    if (!item.isWord) {
      return {
        surface: item.text,
        baseForm: item.text,
        isWord: false,
        hasKanji: false,
        status: 'ignored' as WordStatus,
      };
    }

    const vocabHit = vocabMap[item.text];
    const reading = vocabHit?.reading || readingCache[item.text] || undefined;

    const token: Token = {
      surface: item.text,
      baseForm: item.text,
      reading,
      isWord: true,
      hasKanji: true,
      status: vocabHit ? vocabHit.status : 'unknown',
    };

    return attachVocabMetadata(token, vocabHit);
  });
}

export const LANGUAGE_PACKS: Record<TargetLanguage, LanguagePack> = {
  ja: {
    id: 'ja',
    displayName: 'Japanese (日本語)',
    shortLabel: '日本語',
    iso639: 'ja',
    supportsFurigana: true,
    hasTargetScript: (text: string) => JA_SCRIPT_REGEX.test(text),
    tokenize: (text, vocabMap = {}, readingCache = {}) =>
      tokenizeJapanese(text, vocabMap, readingCache),
  },
  ko: {
    id: 'ko',
    displayName: 'Korean (한국어)',
    shortLabel: '한국어',
    iso639: 'ko',
    supportsFurigana: false,
    hasTargetScript: (text: string) => KO_SCRIPT_REGEX.test(text),
    tokenize: tokenizeKorean,
  },
  zh: {
    id: 'zh',
    displayName: 'Mandarin Chinese (中文)',
    shortLabel: '中文',
    iso639: 'zh',
    supportsFurigana: false,
    hasTargetScript: (text: string) => ZH_SCRIPT_REGEX.test(text),
    tokenize: tokenizeChinese,
  },
};

export function getLanguagePack(lang?: TargetLanguage): LanguagePack {
  return (lang && LANGUAGE_PACKS[lang]) || LANGUAGE_PACKS.ja;
}

export function tokenizeForLanguage(
  text: string,
  lang?: TargetLanguage,
  vocabMap: Record<string, VocabEntry> = {},
  readingCache: Record<string, string> = {}
): Token[] {
  return getLanguagePack(lang).tokenize(text, vocabMap, readingCache);
}

/**
 * Detects the dominant immersion language from script counts:
 * - Hangul > Kana -> 'ko'
 * - Hanzi > 0 with zero Kana and zero Hangul -> 'zh'
 * - Otherwise -> 'ja'
 */
export function detectDominantLanguage(text: string): TargetLanguage {
  const kanaCount = text.match(KANA_GLOBAL_REGEX)?.length ?? 0;
  const hangulCount = text.match(HANGUL_GLOBAL_REGEX)?.length ?? 0;
  const hanziCount = text.match(HANZI_GLOBAL_REGEX)?.length ?? 0;

  if (hangulCount > kanaCount) {
    return 'ko';
  }
  if (hanziCount > 0 && kanaCount === 0 && hangulCount === 0) {
    return 'zh';
  }
  return 'ja';
}
