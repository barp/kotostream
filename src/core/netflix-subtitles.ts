/**
 * Pure helpers for discovering, ranking, and validating Netflix native Japanese subtitle tracks.
 */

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
  displayName: string;
}

const JAPANESE_CHAR_REGEX = /[\u3040-\u309F\u30A0-\u30FF\u4E00-\u9FFF\u3400-\u4DBF]/;

const PREFERRED_TTML_PROFILES = [
  'dfxp-ls-sdh',
  'imsc1.1',
  'simplesdh',
  'nflx-cmisc',
];

const PREFERRED_VTT_PROFILES = [
  'webvtt-lssdh-ios8',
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

function collectDownloadUrlsFromProfile(profileObj: unknown): string[] {
  if (!profileObj || typeof profileObj !== 'object') return [];
  const obj = profileObj as Record<string, unknown>;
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
): { profile: string; format: 'ttml' | 'vtt'; urls: string[] } | null {
  const keys = Object.keys(ttDownloadables);
  if (keys.length === 0) return null;

  // 1. Exact preferred TTML/DFXP single-file XML profiles
  for (const preferred of PREFERRED_TTML_PROFILES) {
    if (preferred in ttDownloadables) {
      const urls = collectDownloadUrlsFromProfile(ttDownloadables[preferred]);
      if (urls.length > 0) {
        return { profile: preferred, format: 'ttml', urls };
      }
    }
  }

  // 2. Any other TTML/DFXP/IMSC/SDH non-VTT profile
  for (const key of keys) {
    const lower = key.toLowerCase();
    if (lower.includes('vtt') || lower.includes('image') || lower.includes('isc')) continue;
    if (lower.includes('dfxp') || lower.includes('ttml') || lower.includes('imsc') || lower.includes('sdh') || lower.includes('xml')) {
      const urls = collectDownloadUrlsFromProfile(ttDownloadables[key]);
      if (urls.length > 0) {
        return { profile: key, format: 'ttml', urls };
      }
    }
  }

  // 3. Preferred WebVTT profile fallback
  for (const preferred of PREFERRED_VTT_PROFILES) {
    if (preferred in ttDownloadables) {
      const urls = collectDownloadUrlsFromProfile(ttDownloadables[preferred]);
      if (urls.length > 0) {
        return { profile: preferred, format: 'vtt', urls };
      }
    }
  }

  // 4. Any remaining WebVTT profile
  for (const key of keys) {
    if (key.toLowerCase().includes('vtt')) {
      const urls = collectDownloadUrlsFromProfile(ttDownloadables[key]);
      if (urls.length > 0) {
        return { profile: key, format: 'vtt', urls };
      }
    }
  }

  return null;
}

interface ManifestCandidate {
  movieId: string;
  timedtexttracks: unknown[];
}

function findManifestCandidates(root: unknown, fallbackMovieId: string): ManifestCandidate[] {
  const results: ManifestCandidate[] = [];
  const visited = new Set<unknown>();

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
    const localMovieId =
      obj.movieId !== undefined && obj.movieId !== null
        ? String(obj.movieId)
        : obj.viewableId !== undefined && obj.viewableId !== null
          ? String(obj.viewableId)
          : inheritedMovieId;

    if (Array.isArray(obj.timedtexttracks)) {
      results.push({
        movieId: localMovieId,
        timedtexttracks: obj.timedtexttracks,
      });
      return;
    }

    // Only descend into likely wrapper keys to keep inspection ultra-fast
    for (const key of ['result', 'value', 'payload', 'manifest', 'data', 'video']) {
      if (key in obj) {
        walk(obj[key], localMovieId, depth + 1);
      }
    }
  };

  walk(root, fallbackMovieId, 0);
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
            : `ja-${i}-${downloadable.profile}`;

      const displayLabel = languageDescription
        ? languageDescription
        : isClosedCaptions
          ? 'Japanese [CC]'
          : isForcedNarrative
            ? 'Japanese (Forced)'
            : 'Japanese';

      const displayName = `Netflix · ${displayLabel}`;
      const dedupeKey = `${candidate.movieId}:${trackId}:${downloadable.urls[0]}`;
      if (seenKeys.has(dedupeKey)) continue;
      seenKeys.add(dedupeKey);

      tracks.push({
        movieId: candidate.movieId,
        trackId,
        language: language || 'ja',
        languageDescription: displayLabel,
        isForcedNarrative,
        isClosedCaptions,
        profile: downloadable.profile,
        format: downloadable.format,
        urls: downloadable.urls,
        displayName,
      });
    }
  }

  return tracks.sort((a, b) => scoreTrack(b) - scoreTrack(a));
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
