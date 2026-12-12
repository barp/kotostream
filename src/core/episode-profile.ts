import type { EpisodeProfile, EpisodeRadarScore, Token, VocabEntry, WordStatus } from '../types';
import { hasLocalExact, lookupLocal, PARTICLE_SET } from './dictionary';
import {
  buildReadingIndex,
  findVocabEntry,
  tokenizeJapanese,
  type ReadingIndex,
} from './tokenizer';

const MAX_PROFILE_LEMMAS = 2500;
const MAX_PROFILE_CUES = 1200;

// Platform prefix/suffix noise commonly attached to page/video titles
const RE_PLATFORM_PREFIX = /^\s*(?:Amazon(?:\.co\.jp|\.com)?|Prime Video)\s*[:：]\s*/i;
const RE_WATCH_PREFIX = /^\s*Watch\s+/i;
const RE_JP_WATCH_SUFFIX = /を観る\s*$/;
const RE_PLATFORM_SUFFIX =
  /\s*(?:[—–―－─‒−‐‑\-|｜])\s*(?:(?:Amazon\s*)?Prime Video.*|YouTube|Netflix)\s*$/i;

// Bracketed metadata tags like [1080p], (Sub), (Dub), (Season 2), 【公式】, 【日本語字幕】
const METADATA_TAG_INNER = [
  '\\d{3,4}p',
  '[248]k',
  'u?f?hd',
  'sd',
  'hdr(?:10)?',
  'bd(?:rip)?',
  'blu[-\\s]?ray',
  'dvd(?:rip)?',
  'web[-\\s]?(?:dl|rip)?',
  'x26[45]',
  'h\\.?26[45]',
  'hevc',
  'av1',
  '10[-\\s]?bit',
  'aac',
  'flac',
  'raw',
  'cc',
  'dual[-\\s]?audio',
  'multi[-\\s]?sub(?:s)?',
  '(?:eng(?:lish)?|en|jp|jpn|japanese)?\\s*(?:sub|subs|subbed|dub|dubbed)',
  'official(?:\\s+(?:video|mv|pv|trailer|teaser|audio|clip))?',
  'mv',
  'pv',
  'full(?:\\s+ver(?:sion)?)?',
  'tv',
  'ova',
  'ona',
  'movie',
  'uncensored',
  '公式',
  '(?:日本語|英語)?字幕(?:付き|あり)?',
  '吹替|吹き替え',
  '高画質',
  '無料',
  '限定',
  'フル',
  's\\d+\\s*[·•.,\\-:\\s]*e(?:p\\.?|pisode)?\\s*\\d+',
  'season\\s*\\d+',
  'シーズン\\s*\\d+',
  'ep(?:isode|\\.)?\\s*\\d+',
  'エピソード\\s*\\d+',
  '第\\s*\\d+\\s*[話期]',
  '\\d+\\s*話',
  '#\\s*\\d+',
  '(?:19|20)\\d{2}',
].join('|');

const RE_BRACKET_METADATA_TAG = new RegExp(
  `(?:\\[|【|\\()\\s*(?:${METADATA_TAG_INNER})(?:\\s*[,/|·•\\-+&]\\s*(?:${METADATA_TAG_INNER}))*\\s*(?:\\]|】|\\))`,
  'gi'
);

// Season & episode markers anywhere in a title (after NFKC normalization)
const RE_SEASON_EPISODE_MARKERS: RegExp[] = [
  /\bS\d{1,3}\s*[·•.,\-:\s]*E(?:p\.?|pisode)?\s*\d{1,4}\b/gi,
  /\bSeason\s*\d{1,3}\b/gi,
  /シーズン\s*\d{1,3}/g,
  /\b\d{1,2}x\d{1,4}\b/gi,
  /\bEpisodes?\s*\d{1,4}\b/gi,
  /\bEp\.?\s*\d{1,4}\b/gi,
  /\bE\d{1,4}\b/g,
  /エピソード\s*\d{1,4}/g,
  /第\s*\d{1,4}\s*話/g,
  /第\s*\d{1,2}\s*期/g,
  /\d{1,4}\s*話/g,
  /#\s*\d{1,4}\b/g,
];

const RE_APOSTROPHE = /['’`]/g;
const RE_NOISE_CHARS = /[^\p{L}\p{N}\u30FC\u3005]+/gu;
const RE_MULTI_SPACE = /\s+/g;

function cleanPunctuationAndCase(input: string): string {
  return input
    .replace(RE_APOSTROPHE, '')
    .replace(RE_NOISE_CHARS, ' ')
    .replace(RE_MULTI_SPACE, ' ')
    .toLowerCase()
    .trim();
}

/**
 * Normalizes a show/video title into a canonical lookup key for matching
 * EpisodeProfiles across watch pages and Netflix/YouTube browse cards.
 *
 * - NFKC-normalizes width/compatibility forms
 * - Strips platform chrome, bracketed metadata tags ([1080p], (Sub), 【公式】),
 *   and season/episode markers (S01E02, Season 2, Ep. 4, 第12話, #05, etc.)
 * - Strips punctuation/whitespace noise, lowercases Latin characters, and trims.
 */
export function normalizeProfileTitle(raw: string): string {
  if (!raw) return '';

  const nfkc = raw.normalize('NFKC');
  let text = nfkc
    .replace(RE_PLATFORM_PREFIX, '')
    .replace(RE_WATCH_PREFIX, '')
    .replace(RE_JP_WATCH_SUFFIX, '')
    .replace(RE_PLATFORM_SUFFIX, '');

  // Strip known metadata tags in [], (), 【】 (iterative in case of adjacent/nested tags)
  let prev = '';
  while (text !== prev) {
    prev = text;
    text = text.replace(RE_BRACKET_METADATA_TAG, ' ');
  }

  for (const pattern of RE_SEASON_EPISODE_MARKERS) {
    text = text.replace(pattern, ' ');
  }

  const cleaned = cleanPunctuationAndCase(text);
  if (cleaned) return cleaned;

  // Fallback if the raw string consisted exclusively of episode/tag tokens
  return cleanPunctuationAndCase(nfkc);
}

const RE_NETFLIX_ID = /\/(?:watch|title)\/(\d+)/i;
const RE_YT_ID = /^[A-Za-z0-9_-]{11}$/;
const RE_YT_SHORTS_PATH = /\/(?:shorts|embed|live)\/([A-Za-z0-9_-]{11})(?:[/?#]|$)/i;
const RE_YT_SHORT_HOST_PATH = /^\/([A-Za-z0-9_-]{11})(?:[/?#]|$)/;
const RE_PRIME_DETAIL = /\/detail\/([A-Z0-9]+)/;
const RE_PRIME_GTI = /^[A-Za-z0-9._-]+$/;

/**
 * Extracts a stable platform-scoped media key from a streaming video or browse URL.
 */
export function extractMediaKeyFromUrl(url: string): {
  mediaKey: string;
  platform: EpisodeProfile['platform'];
} {
  const trimmed = (url ?? '').trim();
  if (!trimmed) {
    return { mediaKey: 'other:', platform: 'other' };
  }

  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.toLowerCase();

    // Netflix: /watch/<id> or /title/<id>
    if (host === 'netflix.com' || host.endsWith('.netflix.com')) {
      const m = parsed.pathname.match(RE_NETFLIX_ID);
      if (m) {
        return { mediaKey: `netflix:${m[1]}`, platform: 'netflix' };
      }
      return {
        mediaKey: `other:${parsed.origin}${parsed.pathname}`,
        platform: 'other',
      };
    }

    // YouTube: youtu.be/<id>, youtube.com/watch?v=<id>, /shorts/<id>
    if (host === 'youtu.be' || host.endsWith('.youtu.be')) {
      const m = parsed.pathname.match(RE_YT_SHORT_HOST_PATH);
      if (m) {
        return { mediaKey: `youtube:${m[1]}`, platform: 'youtube' };
      }
    } else if (
      host === 'youtube.com' ||
      host.endsWith('.youtube.com') ||
      host === 'youtube-nocookie.com' ||
      host.endsWith('.youtube-nocookie.com')
    ) {
      const vParam = parsed.searchParams.get('v');
      if (vParam && RE_YT_ID.test(vParam)) {
        return { mediaKey: `youtube:${vParam}`, platform: 'youtube' };
      }
      const shortsMatch = parsed.pathname.match(RE_YT_SHORTS_PATH);
      if (shortsMatch) {
        return { mediaKey: `youtube:${shortsMatch[1]}`, platform: 'youtube' };
      }
    }

    // Prime Video: /detail/<id> or ?gti=<id>
    if (
      host === 'primevideo.com' ||
      host.endsWith('.primevideo.com') ||
      host.includes('amazon.')
    ) {
      const detailMatch = parsed.pathname.match(RE_PRIME_DETAIL);
      if (detailMatch) {
        return { mediaKey: `prime:${detailMatch[1]}`, platform: 'prime' };
      }
      const gti = parsed.searchParams.get('gti');
      if (gti && RE_PRIME_GTI.test(gti)) {
        return { mediaKey: `prime:${gti}`, platform: 'prime' };
      }
    }

    return {
      mediaKey: `other:${parsed.origin}${parsed.pathname}`,
      platform: 'other',
    };
  } catch {
    // Fallback for malformed or relative URLs
    const ytShort = trimmed.match(/youtu\.be\/([A-Za-z0-9_-]{11})/i);
    if (ytShort) return { mediaKey: `youtube:${ytShort[1]}`, platform: 'youtube' };

    const ytQuery = trimmed.match(/[?&]v=([A-Za-z0-9_-]{11})(?:[&#]|$)/);
    if (ytQuery) return { mediaKey: `youtube:${ytQuery[1]}`, platform: 'youtube' };

    const ytShorts = trimmed.match(RE_YT_SHORTS_PATH);
    if (ytShorts) return { mediaKey: `youtube:${ytShorts[1]}`, platform: 'youtube' };

    const primeDetail = trimmed.match(RE_PRIME_DETAIL);
    if (primeDetail) return { mediaKey: `prime:${primeDetail[1]}`, platform: 'prime' };

    const primeGti = trimmed.match(/[?&]gti=([A-Za-z0-9._-]+)/);
    if (primeGti) return { mediaKey: `prime:${primeGti[1]}`, platform: 'prime' };

    return { mediaKey: `other:${trimmed}`, platform: 'other' };
  }
}

/**
 * Builds a privacy-preserving, non-expressive EpisodeProfile from subtitle cues.
 * Stores ONLY lemma frequency histograms (top 2500) and per-cue deduplicated lemma sets
 * (up to 1200 cues) — zero raw subtitle text is retained.
 */
export function buildEpisodeProfile(params: {
  mediaKey: string;
  title: string;
  platform: EpisodeProfile['platform'];
  cues: Array<{ text: string }>;
  tokenizeCue?: (text: string) => Token[];
}): EpisodeProfile {
  const tokenize = params.tokenizeCue ?? ((text: string) => tokenizeJapanese(text));
  const rawCounts = new Map<string, number>();
  const cueLemmaLists: string[][] = [];

  for (let i = 0; i < params.cues.length; i++) {
    const rawText = params.cues[i]?.text;
    if (!rawText) continue;

    const tokens = tokenize(rawText);
    if (!tokens || tokens.length === 0) continue;

    const cueSet = new Set<string>();
    for (let j = 0; j < tokens.length; j++) {
      const tok = tokens[j];
      if (!tok.isWord || tok.status === 'ignored') continue;
      const lemma = (tok.baseForm || tok.surface).trim();
      if (!lemma) continue;

      rawCounts.set(lemma, (rawCounts.get(lemma) ?? 0) + 1);
      cueSet.add(lemma);
    }

    if (cueSet.size > 0 && cueLemmaLists.length < MAX_PROFILE_CUES) {
      cueLemmaLists.push(Array.from(cueSet));
    }
  }

  // Cap lemma histogram at top 2500 lemmas by frequency
  const lemmas: Record<string, number> = {};
  let totalWords = 0;

  if (rawCounts.size <= MAX_PROFILE_LEMMAS) {
    for (const [lemma, count] of rawCounts) {
      lemmas[lemma] = count;
      totalWords += count;
    }
  } else {
    const sorted = Array.from(rawCounts.entries()).sort((a, b) => {
      const diff = b[1] - a[1];
      return diff !== 0 ? diff : a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0;
    });
    for (let i = 0; i < MAX_PROFILE_LEMMAS; i++) {
      const [lemma, count] = sorted[i];
      lemmas[lemma] = count;
      totalWords += count;
    }
  }

  return {
    mediaKey: params.mediaKey,
    title: params.title,
    titleNorm: normalizeProfileTitle(params.title),
    platform: params.platform,
    totalWords,
    cueCount: cueLemmaLists.length,
    lemmas,
    cueLemmaLists,
    updatedAt: Date.now(),
  };
}

function resolveLemmaStatus(
  lemma: string,
  vocabMap: Record<string, VocabEntry>,
  readingIndex: ReadingIndex
): WordStatus {
  // Fast path: exact dictionary-key match
  const exact = vocabMap[lemma];
  if (exact) return exact.status;

  // Safe kana/kanji matching via reading index without kanji homophone collisions
  const localReading = hasLocalExact(lemma) ? lookupLocal(lemma)?.reading : undefined;
  const hit = findVocabEntry([lemma], localReading, vocabMap, readingIndex);
  if (hit) return hit.entry.status;

  if (PARTICLE_SET.has(lemma)) return 'ignored';
  return 'unknown';
}

/**
 * Scores an EpisodeProfile against the user's personal vocabulary 100% client-side.
 * Executes in <2ms per episode by memoizing lemma status resolution and avoiding
 * per-cue allocations.
 */
export function scoreProfileAgainstVocab(
  profile: EpisodeProfile,
  vocabMap: Record<string, VocabEntry>,
  precomputedReadingIndex?: ReadingIndex
): EpisodeRadarScore {
  const readingIndex = precomputedReadingIndex ?? buildReadingIndex(vocabMap);
  const statusCache = new Map<string, WordStatus>();

  let knownTokenOccurrences = 0;
  let nonIgnoredTokenOccurrences = 0;
  let unknownUniqueCount = 0;
  let countedTotalWords = 0;

  const lemmaEntries = Object.entries(profile.lemmas);
  for (let i = 0; i < lemmaEntries.length; i++) {
    const [lemma, count] = lemmaEntries[i];
    if (count <= 0) continue;
    countedTotalWords += count;

    const status = resolveLemmaStatus(lemma, vocabMap, readingIndex);
    statusCache.set(lemma, status);

    if (status === 'ignored') continue;
    nonIgnoredTokenOccurrences += count;
    if (status === 'known') {
      knownTokenOccurrences += count;
    } else if (status === 'unknown') {
      unknownUniqueCount++;
    }
  }

  const knownPercent =
    nonIgnoredTokenOccurrences > 0
      ? Math.max(0, Math.min(100, Math.round((knownTokenOccurrences / nonIgnoredTokenOccurrences) * 100)))
      : 0;

  let oneTargetCount = 0;
  const cueLists = profile.cueLemmaLists;
  for (let i = 0; i < cueLists.length; i++) {
    const cueLemmas = cueLists[i];
    let firstUnknown: string | null = null;
    let unknownDistinct = 0;

    for (let j = 0; j < cueLemmas.length; j++) {
      const lemma = cueLemmas[j];
      let status = statusCache.get(lemma);
      if (status === undefined) {
        status = resolveLemmaStatus(lemma, vocabMap, readingIndex);
        statusCache.set(lemma, status);
      }

      if (status === 'unknown') {
        if (firstUnknown === null) {
          firstUnknown = lemma;
          unknownDistinct = 1;
        } else if (lemma !== firstUnknown) {
          unknownDistinct = 2;
          break;
        }
      }
    }

    if (unknownDistinct === 1) {
      oneTargetCount++;
    }
  }

  return {
    mediaKey: profile.mediaKey,
    title: profile.title,
    knownPercent,
    oneTargetCount,
    unknownUniqueCount,
    totalWords: profile.totalWords > 0 ? profile.totalWords : countedTotalWords,
    cueCount: profile.cueCount > 0 ? profile.cueCount : cueLists.length,
  };
}
