/**
 * Pure helpers for discovering, ranking, and validating Netflix native Japanese subtitle tracks.
 */

import type { SubtitleLine } from '../types';

export const NETFLIX_BRIDGE_CHANNEL = 'kotostream-netflix-bridge';

export interface NetflixSubtitleTrackInfo {
  movieId: string;
  trackId: string;
  language: string;
  languageDescription: string;
  isForcedNarrative: boolean;
  isClosedCaptions: boolean;
  profile: string;
  format: 'ttml' | 'vtt';
  urls: string[];
  fallbackUrls?: string[];
  displayName: string;
}

export interface NetflixManifestUrlEntry {
  url: string;
  movieId: string;
  isJapanese: boolean;
  isForcedNarrative: boolean;
  trackId: string;
  displayName: string;
}

const JAPANESE_CHAR_REGEX = /[\u3040-\u309F\u30A0-\u30FF\u4E00-\u9FFF\u3400-\u4DBF]/;
const JAPANESE_KANA_REGEX = /[\u3040-\u309F\u30A0-\u30FF]/;
const NUMERIC_ID_REGEX = /^\d+$/;

const PREFERRED_TTML_PROFILES = [
  'dfxp-ls-sdh',
  'imsc1.1',
  'simplesdh',
];

const PREFERRED_VTT_PROFILES = [
  'webvtt-lssdh-ios8',
];

const SKIP_MANIFEST_KEYS = new Set([
  'adverts',
  'adbreaks',
  'ads',
  'auxiliarymanifests',
  'auxiliary_manifests',
]);

const WRAPPER_MANIFEST_KEYS = [
  'result',
  'value',
  'payload',
  'manifest',
  'licensedManifest',
  'manifests',
  'data',
  'video',
  'viewables',
];

/**
 * Extracts the numeric Netflix watch/title ID from a URL like `https://www.netflix.com/watch/81234567`.
 */
export function extractMovieIdFromUrl(rawUrl: string): string | null {
  try {
    const u = new URL(rawUrl);
    const match = /\/watch\/(\d+)/.exec(u.pathname);
    return match ? match[1] : null;
  } catch {
    const match = /\/watch\/(\d+)/.exec(rawUrl);
    return match ? match[1] : null;
  }
}

/**
 * Returns true if the language code or description refers to Japanese.
 */
export function isJapaneseLanguage(language?: string, description?: string): boolean {
  const lang = (language ?? '').trim().toLowerCase();
  if (lang === 'ja' || lang === 'jpn' || lang.startsWith('ja-') || lang.startsWith('ja_')) {
    return true;
  }
  const desc = (description ?? '').trim();
  if (/日本語|\bjapanese\b/i.test(desc)) {
    return true;
  }
  return false;
}

/**
 * Returns true if the subtitle text contains Japanese characters (hiragana, katakana, or kanji).
 */
export function isJapaneseSubtitleText(text: string): boolean {
  return JAPANESE_CHAR_REGEX.test(text);
}

/**
 * Stricter Japanese check for full TTML/VTT subtitle documents:
 * - Rejects documents that explicitly declare a non-Japanese xml:lang (e.g., zh-Hant, ko, en).
 * - Accepts explicit xml:lang="ja..." or documents containing Japanese kana (hiragana/katakana)
 *   so Chinese CJK-only tracks are never mistaken for Japanese.
 */
export function isJapaneseSubtitleDocument(text: string): boolean {
  const head = text.slice(0, 1200);
  const langMatch = /xml:lang\s*=\s*["']([^"']+)["']/i.exec(head);
  if (langMatch) {
    return isJapaneseLanguage(langMatch[1]);
  }
  return JAPANESE_KANA_REGEX.test(text.slice(0, 6000));
}

/**
 * Validates that a subtitle download URL points to a known Netflix CDN / domain over HTTPS.
 */
export function isAllowedNetflixSubtitleUrl(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'https:') return false;
    const host = u.hostname.toLowerCase();
    return (
      host === 'netflix.com' ||
      host.endsWith('.netflix.com') ||
      host.endsWith('.nflxvideo.net') ||
      host.endsWith('.nflxso.net') ||
      host.endsWith('.nflximg.net') ||
      host.endsWith('.nflxext.com')
    );
  } catch {
    return false;
  }
}

function normalizeNumericMovieId(value: unknown): string {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) {
    return String(value);
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (NUMERIC_ID_REGEX.test(trimmed)) return trimmed;
  }
  return '';
}

function isAdLikeManifestObject(obj: Record<string, unknown>): boolean {
  if (obj.isAd === true || obj.adId !== undefined) return true;
  const type = typeof obj.type === 'string' ? obj.type.toLowerCase() : '';
  if (type === 'ad' || type === 'advert') return true;
  const viewableType = typeof obj.viewableType === 'string' ? obj.viewableType.toUpperCase() : '';
  if (viewableType === 'AD' || viewableType === 'ADVERT') return true;
  return false;
}

function collectDownloadUrlsFromProfile(profileObj: unknown): string[] {
  if (!profileObj || typeof profileObj !== 'object') return [];
  const obj = profileObj as Record<string, unknown>;
  if (obj.isImageBased === true) return [];
  const urls: string[] = [];

  // Shape 1: { downloadUrls: { "1": "https://...", "2": "https://..." } }
  if (obj.downloadUrls && typeof obj.downloadUrls === 'object') {
    for (const val of Object.values(obj.downloadUrls as Record<string, unknown>)) {
      if (typeof val === 'string' && val.startsWith('http')) {
        urls.push(val);
      }
    }
  }

  // Shape 2: { urls: [{ url: "https://..." }, ...] } or string[]
  if (Array.isArray(obj.urls)) {
    for (const item of obj.urls) {
      if (typeof item === 'string' && item.startsWith('http')) {
        urls.push(item);
      } else if (item && typeof item === 'object' && typeof (item as { url?: unknown }).url === 'string') {
        const u = (item as { url: string }).url;
        if (u.startsWith('http')) urls.push(u);
      }
    }
  }

  // Deduplicate preserving order
  return Array.from(new Set(urls));
}

function pickBestDownloadable(
  ttDownloadables: Record<string, unknown>
): { profile: string; format: 'ttml' | 'vtt'; urls: string[]; fallbackUrls: string[] } | null {
  const keys = Object.keys(ttDownloadables);
  if (keys.length === 0) return null;

  const rankedProfiles: Array<{ profile: string; format: 'ttml' | 'vtt'; urls: string[] }> = [];
  const seenProfiles = new Set<string>();

  const tryAddProfile = (profile: string, format: 'ttml' | 'vtt') => {
    if (seenProfiles.has(profile) || !(profile in ttDownloadables)) return;
    const urls = collectDownloadUrlsFromProfile(ttDownloadables[profile]);
    if (urls.length > 0) {
      seenProfiles.add(profile);
      rankedProfiles.push({ profile, format, urls });
    }
  };

  // 1. Exact preferred TTML/DFXP single-file XML profiles
  for (const preferred of PREFERRED_TTML_PROFILES) {
    tryAddProfile(preferred, 'ttml');
  }

  // 2. Any other TTML/DFXP/IMSC/SDH non-VTT, non-binary profile
  for (const key of keys) {
    const lower = key.toLowerCase();
    if (lower.includes('vtt') || lower.includes('image') || lower.includes('isc') || lower.includes('cmisc')) {
      continue;
    }
    if (
      lower.includes('dfxp') ||
      lower.includes('ttml') ||
      lower.includes('imsc') ||
      lower.includes('sdh') ||
      lower.includes('xml')
    ) {
      tryAddProfile(key, 'ttml');
    }
  }

  // 3. Preferred WebVTT profile fallback
  for (const preferred of PREFERRED_VTT_PROFILES) {
    tryAddProfile(preferred, 'vtt');
  }

  // 4. Any remaining WebVTT profile
  for (const key of keys) {
    if (key.toLowerCase().includes('vtt')) {
      tryAddProfile(key, 'vtt');
    }
  }

  if (rankedProfiles.length === 0) return null;

  const primary = rankedProfiles[0];
  const primarySet = new Set(primary.urls);
  const fallbackUrls: string[] = [];
  for (let i = 1; i < rankedProfiles.length; i++) {
    for (const u of rankedProfiles[i].urls) {
      if (!primarySet.has(u) && !fallbackUrls.includes(u)) {
        fallbackUrls.push(u);
      }
    }
  }

  return {
    profile: primary.profile,
    format: primary.format,
    urls: primary.urls,
    fallbackUrls,
  };
}

interface ManifestCandidate {
  movieId: string;
  timedtexttracks: unknown[];
}

function findManifestCandidates(root: unknown, fallbackMovieId: string): ManifestCandidate[] {
  const results: ManifestCandidate[] = [];
  const visited = new Set<unknown>();
  const normalizedFallback = normalizeNumericMovieId(fallbackMovieId);

  const walk = (node: unknown, inheritedMovieId: string, depth: number) => {
    if (!node || typeof node !== 'object' || depth > 6 || visited.has(node)) return;
    visited.add(node);

    if (Array.isArray(node)) {
      for (const item of node) {
        walk(item, inheritedMovieId, depth + 1);
      }
      return;
    }

    const obj = node as Record<string, unknown>;
    if (isAdLikeManifestObject(obj)) return;

    const localMovieId =
      normalizeNumericMovieId(obj.movieId) ||
      normalizeNumericMovieId(obj.viewableId) ||
      normalizeNumericMovieId(obj.videoId) ||
      inheritedMovieId;

    if (Array.isArray(obj.timedtexttracks)) {
      const resolvedId = localMovieId || normalizedFallback;
      if (resolvedId) {
        results.push({
          movieId: resolvedId,
          timedtexttracks: obj.timedtexttracks,
        });
      }
      return;
    }

    // Descend into known manifest wrapper keys, skipping ad/auxiliary containers
    for (const key of WRAPPER_MANIFEST_KEYS) {
      if (key in obj && !SKIP_MANIFEST_KEYS.has(key.toLowerCase())) {
        const child = obj[key];
        walk(child, localMovieId, depth + 1);

        // Also handle numeric-ID dictionaries such as { viewables: { "81234567": { timedtexttracks: [...] } } }
        if (child && typeof child === 'object' && !Array.isArray(child)) {
          for (const [subKey, subVal] of Object.entries(child as Record<string, unknown>)) {
            if (NUMERIC_ID_REGEX.test(subKey) && subVal && typeof subVal === 'object') {
              walk(subVal, subKey, depth + 2);
            }
          }
        }
      }
    }
  };

  walk(root, '', 0);
  return results;
}

function scoreTrack(track: NetflixSubtitleTrackInfo): number {
  let score = 0;
  if (!track.isForcedNarrative) score += 1000;
  // Prefer standard subtitles slightly over CC when both exist; both are full Japanese tracks
  if (!track.isClosedCaptions) score += 50;
  if (track.format === 'ttml') score += 20;
  if (track.profile === 'dfxp-ls-sdh') score += 5;
  else if (track.profile === 'imsc1.1') score += 4;
  return score;
}

function parseTrackFlags(t: Record<string, unknown>, idx: number, fallbackProfile: string) {
  const language = typeof t.language === 'string' ? t.language : '';
  const languageDescription =
    typeof t.languageDescription === 'string' ? t.languageDescription : '';
  const trackType = typeof t.trackType === 'string' ? t.trackType.toUpperCase() : '';
  const rawTrackType = typeof t.rawTrackType === 'string' ? t.rawTrackType.toLowerCase() : '';

  const isForcedNarrative =
    t.isForcedNarrative === true || trackType === 'FORCED_NARRATIVE';
  const isClosedCaptions =
    trackType === 'ASSISTIVE' ||
    rawTrackType === 'closedcaptions' ||
    /\[cc\]|closed\s*caption|字幕ガイド|聴覚障害/i.test(languageDescription);

  const trackId =
    typeof t.new_track_id === 'string' && t.new_track_id
      ? t.new_track_id
      : typeof t.trackId === 'string' && t.trackId
        ? t.trackId
        : `ja-${idx}-${fallbackProfile}`;

  const displayLabel = languageDescription
    ? languageDescription
    : isClosedCaptions
      ? 'Japanese [CC]'
      : isForcedNarrative
        ? 'Japanese (Forced)'
        : 'Japanese';

  return {
    language,
    languageDescription,
    isForcedNarrative,
    isClosedCaptions,
    trackId,
    displayLabel,
    displayName: `Netflix · ${displayLabel}`,
  };
}

/**
 * Extracts all downloadable Japanese subtitle tracks from a parsed Netflix playback manifest object.
 */
export function extractNetflixJapaneseTracks(
  payload: unknown,
  fallbackMovieId = ''
): NetflixSubtitleTrackInfo[] {
  const candidates = findManifestCandidates(payload, fallbackMovieId);
  if (candidates.length === 0) return [];

  const tracks: NetflixSubtitleTrackInfo[] = [];
  const seenKeys = new Set<string>();

  for (const candidate of candidates) {
    for (let i = 0; i < candidate.timedtexttracks.length; i++) {
      const raw = candidate.timedtexttracks[i];
      if (!raw || typeof raw !== 'object') continue;
      const t = raw as Record<string, unknown>;

      if (t.isNoneTrack === true) continue;

      const language = typeof t.language === 'string' ? t.language : '';
      const languageDescription =
        typeof t.languageDescription === 'string' ? t.languageDescription : '';

      if (!isJapaneseLanguage(language, languageDescription)) continue;

      const ttDownloadables = t.ttDownloadables;
      if (!ttDownloadables || typeof ttDownloadables !== 'object') continue;

      const downloadable = pickBestDownloadable(ttDownloadables as Record<string, unknown>);
      if (!downloadable) continue;

      const flags = parseTrackFlags(t, i, downloadable.profile);

      const dedupeKey = `${candidate.movieId}:${flags.trackId}:${downloadable.urls[0]}`;
      if (seenKeys.has(dedupeKey)) continue;
      seenKeys.add(dedupeKey);

      tracks.push({
        movieId: candidate.movieId,
        trackId: flags.trackId,
        language: flags.language || 'ja',
        languageDescription: flags.displayLabel,
        isForcedNarrative: flags.isForcedNarrative,
        isClosedCaptions: flags.isClosedCaptions,
        profile: downloadable.profile,
        format: downloadable.format,
        urls: downloadable.urls,
        ...(downloadable.fallbackUrls.length > 0 ? { fallbackUrls: downloadable.fallbackUrls } : {}),
        displayName: flags.displayName,
      });
    }
  }

  return tracks.sort((a, b) => scoreTrack(b) - scoreTrack(a));
}

/**
 * Indexes ALL subtitle download URLs from a manifest (Japanese full, Japanese forced, and
 * non-Japanese tracks) with their exact `movieId` so passive XHR/fetch inspection never
 * misattributes a prefetched next-episode, forced-narrative, or other-language subtitle file
 * to the currently playing episode.
 */
export function extractNetflixManifestUrlEntries(
  payload: unknown,
  fallbackMovieId = ''
): NetflixManifestUrlEntry[] {
  const candidates = findManifestCandidates(payload, fallbackMovieId);
  if (candidates.length === 0) return [];

  const entries: NetflixManifestUrlEntry[] = [];
  const seenUrls = new Set<string>();

  for (const candidate of candidates) {
    for (let i = 0; i < candidate.timedtexttracks.length; i++) {
      const raw = candidate.timedtexttracks[i];
      if (!raw || typeof raw !== 'object') continue;
      const t = raw as Record<string, unknown>;
      if (t.isNoneTrack === true) continue;

      const ttDownloadables = t.ttDownloadables;
      if (!ttDownloadables || typeof ttDownloadables !== 'object') continue;

      const flags = parseTrackFlags(t, i, 'any');
      const isJp = isJapaneseLanguage(flags.language, flags.languageDescription);

      for (const profileObj of Object.values(ttDownloadables as Record<string, unknown>)) {
        const urls = collectDownloadUrlsFromProfile(profileObj);
        for (const url of urls) {
          if (seenUrls.has(url)) continue;
          seenUrls.add(url);
          entries.push({
            url,
            movieId: candidate.movieId,
            isJapanese: isJp,
            isForcedNarrative: flags.isForcedNarrative,
            trackId: flags.trackId,
            displayName: flags.displayName,
          });
        }
      }
    }
  }

  return entries;
}

/**
 * Picks the best full Japanese subtitle track to auto-load by default on Netflix.
 * Never auto-loads forced-narrative-only tracks (which only contain occasional sign translations).
 */
export function pickBestNetflixJapaneseTrack(
  tracks: NetflixSubtitleTrackInfo[]
): NetflixSubtitleTrackInfo | null {
  const fullTracks = tracks.filter((t) => !t.isForcedNarrative && t.urls.length > 0);
  if (fullTracks.length === 0) return null;
  return [...fullTracks].sort((a, b) => scoreTrack(b) - scoreTrack(a))[0] ?? null;
}

function normalizeJapaneseForMatch(raw: string): string {
  return raw
    // Strip CC parentheticals / sound effect labels / speaker brackets
    .replace(/[（(][^）)]*[）)]/g, '')
    .replace(/[【\[][^】\]]*[】\]]/g, '')
    .replace(/[♪♫]/g, '')
    // Keep only Japanese characters (hiragana, katakana, kanji)
    .replace(/[^\u3040-\u309F\u30A0-\u30FF\u4E00-\u9FFF\u3400-\u4DBF]/g, '');
}

/**
 * Checks whether a live Japanese subtitle line observed in Netflix's native `.player-timedtext`
 * DOM matches ANY cue in the currently loaded Netflix subtitle track.
 *
 * Returns:
 * - `null` when the DOM text is too short (< 5 Japanese chars after stripping CC tags) to judge reliably
 * - `true` when it matches at least one cue in `cues`
 * - `false` when it does NOT appear anywhere in `cues` (strong signal of a wrong-episode track)
 */
export function doesDomSubtitleMatchTrack(
  domText: string,
  cues: readonly Pick<SubtitleLine, 'text'>[]
): boolean | null {
  const cleanedDom = normalizeJapaneseForMatch(domText);
  if (cleanedDom.length < 5) return null;

  // Build up to 3 overlapping 4-char Japanese anchor windows across the DOM line
  const anchors: string[] = [];
  if (cleanedDom.length <= 6) {
    anchors.push(cleanedDom.slice(0, 4));
  } else {
    anchors.push(cleanedDom.slice(0, 4));
    const mid = Math.floor((cleanedDom.length - 4) / 2);
    anchors.push(cleanedDom.slice(mid, mid + 4));
    anchors.push(cleanedDom.slice(cleanedDom.length - 4));
  }

  for (const cue of cues) {
    const cleanedCue = normalizeJapaneseForMatch(cue.text);
    if (cleanedCue.length < 4) continue;
    if (cleanedCue.includes(cleanedDom) || cleanedDom.includes(cleanedCue)) {
      return true;
    }
    for (const anchor of anchors) {
      if (cleanedCue.includes(anchor)) {
        return true;
      }
    }
  }

  return false;
}
