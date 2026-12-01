export interface ParsedMediaTitle {
  showName: string;
  episodeNumber?: number;
}

const DIGIT = '[0-9０-９]';
// Unicode dash/bar separators commonly used in EN & JP streaming titles (excludes katakana ー U+30FC)
const LONG_DASH_CHAR = '[—–―－─‒−‐‑]';
const ANY_DASH_CHAR = '[—–―－─‒−‐‑-]';

const RE_PRIME_SUFFIX = new RegExp(`\\s*(?:${ANY_DASH_CHAR}|[|｜])\\s*(?:Amazon\\s*)?Prime Video.*$`, 'i');
const RE_PRIME_PREFIX = /^\s*(?:Amazon(?:\.co\.jp|\.com)?|Prime Video)\s*[:：]\s*/i;
const RE_YOUTUBE_SUFFIX = new RegExp(`\\s*${ANY_DASH_CHAR}\\s*YouTube\\s*$`, 'i');
const RE_NETFLIX_SUFFIX = new RegExp(`\\s*${ANY_DASH_CHAR}\\s*Netflix\\s*$`, 'i');

const EPISODE_PATTERNS: RegExp[] = [
  /\bS\d+\s*[,·•.\s-]*E(?:p\.?)?\s*(\d{1,4})\b/i,
  /\bSeason\s*\d+\s*[,·•.\s-]+E(?:p\.?|pisode)?\s*(\d{1,4})\b/i,
  /\b\d+x(\d{1,4})\b/i,
  /\bEpisode\s*(\d{1,4})\b/i,
  /\bEp\.?\s*(\d{1,4})\b/i,
  /\bE(\d{1,4})\b/i,
  /エピソード\s*(\d{1,4})/,
  /第\s*(\d{1,4})\s*話/,
  /(\d{1,4})\s*話/,
  /[#＃♯]\s*(\d{1,4})(?!\d)/,
  // Amazon Prime Video often formats subtitle text as "Show — 4. Episode Title" or "Show ― 4．タイトル"
  new RegExp(`(?:${ANY_DASH_CHAR}+|\\s+ー+\\s+)\\s*(\\d{1,4})(?:\\.\\s+\\S|．\\s*[^\\d\\s])`),
  // "Show - 04 - Episode Title" or "Show ― 04 ― Episode Title"
  new RegExp(`(?:${LONG_DASH_CHAR}+|\\s+[-ー]+\\s+)\\s*(\\d{1,3})\\s+(?:${ANY_DASH_CHAR}+|ー+\\s+)`),
];

const RE_DASH_EXPLICIT_EP = new RegExp(
  `\\s*(?:${ANY_DASH_CHAR}+|\\s+ー+\\s+)\\s*(?:S${DIGIT}+|Season\\s*${DIGIT}+|Ep\\.?\\s*${DIGIT}+|Episode\\s*${DIGIT}+|E${DIGIT}+\\b|${DIGIT}+x${DIGIT}+\\b|[#＃♯]\\s*${DIGIT}+|${DIGIT}+(?:\\.\\s+\\S|．\\s*[^0-9０-９\\s])|シーズン\\s*${DIGIT}+|エピソード\\s*${DIGIT}+|第\\s*${DIGIT}+\\s*話|${DIGIT}+\\s*話).*$`,
  'i'
);
const RE_STANDALONE_EP = new RegExp(
  `\\s*\\(?(?:Season\\s*${DIGIT}+|シーズン\\s*${DIGIT}+|S${DIGIT}+\\s*[,·•.\\s-]*E(?:p\\.?)?\\s*${DIGIT}+|Episode\\s*${DIGIT}+|Ep\\.?\\s*${DIGIT}+|${DIGIT}+x${DIGIT}+\\b|エピソード\\s*${DIGIT}+|第\\s*${DIGIT}+\\s*話|${DIGIT}+\\s*話)\\)?.*$`,
  'i'
);
const RE_COLON_SEASON = new RegExp(`\\s*[:：]\\s*(?:Season\\s*${DIGIT}+|シーズン\\s*${DIGIT}+).*$`, 'i');

const RE_SPACED_SEPARATOR = new RegExp(`^(.+?)\\s+(?:${ANY_DASH_CHAR}+|ー+)\\s+.*$`);
const RE_LEADING_SPACE_DASH = new RegExp(`^(.+?)\\s+(?:${LONG_DASH_CHAR}+|-+(?!\\d)).*$`);
const RE_TRAILING_SPACE_HYPHEN = /^(.+?)-+\s+.*$/;
const RE_ENDS_WITH_LONG_DASH = new RegExp(`${LONG_DASH_CHAR}$`);
const RE_UNSPACED_LONG_DASH = new RegExp(`^(.+?)${LONG_DASH_CHAR}+.*$`);
const RE_TRAILING_DASH = new RegExp(`\\s+${ANY_DASH_CHAR}+$`);

function toHalfwidthDigits(input: string): string {
  return input.replace(/[０-９]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0));
}

/**
 * Extracts a clean show name and optional episode number from streaming player titles
 * (Amazon Prime Video, YouTube, Netflix) for automatic Jimaku.cc subtitle search.
 */
export function parseMediaTitle(rawTitle: string): ParsedMediaTitle {
  let text = rawTitle
    .replace(RE_PRIME_SUFFIX, '')
    .replace(RE_PRIME_PREFIX, '')
    .replace(/^\s*Watch\s+/i, '')
    .replace(/を観る\s*$/, '')
    .replace(RE_YOUTUBE_SUFFIX, '')
    .replace(RE_NETFLIX_SUFFIX, '')
    .trim();

  let episodeNumber: number | undefined;
  const normalizedForEp = toHalfwidthDigits(text);

  for (const pat of EPISODE_PATTERNS) {
    const m = normalizedForEp.match(pat);
    if (m) {
      episodeNumber = Number(m[1]);
      break;
    }
  }

  // 1. Strip everything from a dash/bar separator before explicit season/episode info
  // 2. Strip standalone season/episode info without a leading dash
  text = text
    .replace(RE_DASH_EXPLICIT_EP, '')
    .replace(RE_STANDALONE_EP, '')
    .replace(RE_COLON_SEASON, '')
    .trim();

  // 3. Strip trailing episode/subtitle names separated by "-" or Japanese long dashes ("—", "―", "－", "ー", etc.)
  //    Preserve hyphenated words ("One-Punch Man", "K-ON!"), katakana "ー" inside words ("フリーレン"),
  //    negative numbers ("Godzilla -1.0"), and paired framing dashes ("86―エイティシックス―").
  text = text
    .replace(RE_SPACED_SEPARATOR, '$1')
    .replace(RE_LEADING_SPACE_DASH, '$1')
    .replace(RE_TRAILING_SPACE_HYPHEN, '$1')
    .trim();

  if (!RE_ENDS_WITH_LONG_DASH.test(text)) {
    text = text.replace(RE_UNSPACED_LONG_DASH, '$1').trim();
  }

  text = text.replace(RE_TRAILING_DASH, '').trim();

  return {
    showName: text || rawTitle.trim(),
    episodeNumber,
  };
}

/**
 * Checks whether a subtitle filename (e.g. "Show S01E04.ass", "[Group] Show - 04.srt", "第4話.srt")
 * matches a specific episode number.
 */
export function matchesEpisodeFilename(fileName: string, episodeNumber: number): boolean {
  const n = String(episodeNumber);
  const padded2 = n.padStart(2, '0');
  const padded3 = n.padStart(3, '0');

  const patterns = [
    new RegExp(`(?:^|[^0-9])(?:S\\d+\\s*)?E(?:p\\.?)?0*${episodeNumber}(?:[^0-9]|$)`, 'i'),
    new RegExp(`第\\s*0*${episodeNumber}\\s*話`),
    new RegExp(`(?:^|[^0-9])0*${episodeNumber}\\s*話`),
    new RegExp(`(?:[-_\\s\\[(])(?:${padded3}|${padded2}|${n})(?:[-_\\s\\]).v])`, 'i'),
  ];

  return patterns.some((p) => p.test(fileName));
}
