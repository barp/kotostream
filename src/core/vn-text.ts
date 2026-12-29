/**
 * Visual Novel text ingestion, NVL prefix diffing (essential for 魔法使いの夜 and other
 * full-screen NVL engines that re-emit the accumulated page buffer on each click),
 * speaker extraction, sentence segmentation, and Japanese reading statistics.
 */

export interface VnLineEntry {
  id: string;
  /** Clean text shown in the overlay and backlog */
  text: string;
  /** Raw text as emitted by the texthooker (used for NVL prefix diffing) */
  rawText: string;
  /** Optional detected speaker name (e.g. "蒼子", "有珠", "草十郎") */
  speaker?: string;
  /** Wall-clock ms when this line arrived (used to slice voice audio from ring buffer) */
  receivedAtMs: number;
  /** Source of the line */
  source: 'websocket' | 'clipboard' | 'manual' | 'sample';
  /** Optional cached screenshot captured when the line arrived */
  screenshotDataUrl?: string;
}

export interface VnIngestOptions {
  /** Strip previously seen prefix when an NVL engine re-emits the full page buffer */
  nvlPrefixDiff: boolean;
  /** Ignore exact duplicates of the immediately preceding line */
  dedupeConsecutive: boolean;
  /** Optional character/control noise stripper */
  stripRubyBrackets?: boolean;
}

export interface ParsedVnInput {
  /** Newly revealed text (null if duplicate / empty after cleaning) */
  text: string | null;
  /** Full normalized raw text to remember as the next diff baseline */
  normalizedRaw: string;
  /** Extracted speaker name if present (e.g. `蒼子「...」` or `【蒼子】...`) */
  speaker?: string;
}

const CONTROL_CHARS_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\uFEFF]/g;
const JP_CHAR_RE = /[\u3040-\u309F\u30A0-\u30FF\u4E00-\u9FFF\u3400-\u4DBF々ヶ]/;
const JP_COUNTABLE_RE = /[\u3040-\u309F\u30A0-\u30FF\u4E00-\u9FFF\u3400-\u4DBF々ヶー]/g;

/**
 * Cleans control characters, KiriKiri/engine ruby tags, and normalizes line breaks
 * without destroying intentional Japanese formatting.
 */
export function normalizeVnText(raw: string, stripRubyBrackets = false): string {
  let cleaned = raw
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(CONTROL_CHARS_RE, '');

  // Strip common VN engine inline tags like [r], [l], [p], <ruby>...</ruby>,
  // and 魔法使いの夜 (WoH.exe) furigana tags like `<rしんぼう>辛抱</r>`
  cleaned = cleaned
    .replace(/\[(?:r|l|p|cm|er|wait[^\]]*)\]/gi, '')
    .replace(/<r\s*[^>]+>([^<]*)<\/r>/gi, '$1')
    .replace(/<rt>[^<]*<\/rt>/gi, '')
    .replace(/<\/?(?:ruby|rb|rp|br|font[^>]*)>/gi, '');

  if (stripRubyBrackets) {
    // Strip 《furigana》 (Aozora/KiriKiri ruby annotations)
    cleaned = cleaned.replace(/[|｜]([^《\n]+)《[^》\n]+》/g, '$1').replace(/《[^》\n]+》/g, '');
  }

  // Collapse runs of 3+ newlines into double newline and trim edges
  cleaned = cleaned
    .split('\n')
    .map((line) => line.trimEnd())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return cleaned;
}

/**
 * Checks whether a string contains at least one Japanese character (kana or kanji).
 * Useful for filtering non-Japanese clipboard copies when clipboard monitoring is active.
 */
export function containsJapanese(text: string): boolean {
  return JP_CHAR_RE.test(text);
}

/**
 * Counts Japanese reading characters (hiragana, katakana, kanji, prolonged sound mark),
 * excluding punctuation and whitespace (standard VN reading-speed convention).
 */
export function countJapaneseChars(text: string): number {
  const matches = text.match(JP_COUNTABLE_RE);
  return matches ? matches.length : 0;
}

/**
 * Extracts an optional speaker prefix from common VN dialogue formats:
 * - `【蒼子】「……なるほど」`
 * - `蒼子「……なるほど」`
 * - `蒼子\n「……なるほど」`
 */
export function extractSpeakerAndBody(text: string): { speaker?: string; body: string } {
  const trimmed = text.trim();

  // Pattern 1: 【Speaker】Dialogue
  const bracketMatch = trimmed.match(/^【([^】]{1,20})】\s*([\s\S]+)$/);
  if (bracketMatch) {
    return { speaker: bracketMatch[1].trim(), body: bracketMatch[2].trim() };
  }

  // Pattern 2: Speaker「Dialogue」 or Speaker『Dialogue』 (single-line speaker name up to 14 chars without punctuation)
  const quoteMatch = trimmed.match(/^([^\n。、！？「」『』（）()\s]{1,14})\n?([「『][\s\S]+)$/);
  if (quoteMatch) {
    return { speaker: quoteMatch[1].trim(), body: quoteMatch[2].trim() };
  }

  return { body: trimmed };
}

/**
 * Processes an incoming texthooker payload against the previous raw payload:
 * - Handles exact duplicates
 * - Handles NVL page accumulation (`prevRaw` is a prefix of `incomingRaw`, as in 魔法使いの夜)
 * - Handles slight overlapping tails when hooks re-send the last 1-2 lines
 */
export function processVnIncomingText(
  incomingRaw: string,
  prevNormalizedRaw: string | null,
  options: VnIngestOptions
): ParsedVnInput {
  const normalizedRaw = normalizeVnText(incomingRaw, options.stripRubyBrackets);
  if (!normalizedRaw) {
    return { text: null, normalizedRaw: '' };
  }

  if (options.dedupeConsecutive && prevNormalizedRaw && normalizedRaw === prevNormalizedRaw) {
    return { text: null, normalizedRaw };
  }

  let delta = normalizedRaw;

  if (options.nvlPrefixDiff && prevNormalizedRaw) {
    // Case 1: Strict prefix match (NVL page appends next sentence/paragraph)
    if (normalizedRaw.startsWith(prevNormalizedRaw) && normalizedRaw.length > prevNormalizedRaw.length) {
      delta = normalizedRaw.slice(prevNormalizedRaw.length).trim();
    } else {
      // Case 2: Normalized whitespace prefix match (some hooks alter trailing spaces/newlines)
      const prevCompact = prevNormalizedRaw.replace(/\s+/g, '');
      const nextCompact = normalizedRaw.replace(/\s+/g, '');
      if (prevCompact.length >= 6 && nextCompact.startsWith(prevCompact) && nextCompact.length > prevCompact.length) {
        // Walk normalizedRaw until we've consumed prevCompact.length non-whitespace chars
        let nonWsSeen = 0;
        let cutIdx = 0;
        for (let i = 0; i < normalizedRaw.length; i++) {
          if (!/\s/.test(normalizedRaw[i])) {
            nonWsSeen++;
          }
          if (nonWsSeen >= prevCompact.length) {
            cutIdx = i + 1;
            break;
          }
        }
        delta = normalizedRaw.slice(cutIdx).trim();
      }
    }
  }

  if (!delta) {
    return { text: null, normalizedRaw };
  }

  const { speaker, body } = extractSpeakerAndBody(delta);
  return {
    text: body || delta,
    normalizedRaw,
    ...(speaker ? { speaker } : {}),
  };
}

/**
 * Splits a multi-sentence NVL paragraph into individual sentences for clean sentence mining
 * while preserving Japanese quotes (`「...」`, `『...』`) and ellipses.
 */
export function splitIntoVnSentences(text: string): string[] {
  const trimmed = text.trim();
  if (!trimmed) return [];

  const sentences: string[] = [];
  let current = '';
  let quoteDepth = 0;

  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    const next = trimmed[i + 1] ?? '';

    if (ch === '「' || ch === '『' || ch === '（') {
      quoteDepth++;
      current += ch;
      continue;
    }

    if (ch === '」' || ch === '』' || ch === '）') {
      quoteDepth = Math.max(0, quoteDepth - 1);
      current += ch;
      if (quoteDepth === 0 && (next === '\n' || next === '「' || next === '『')) {
        const piece = current.trim();
        if (piece) sentences.push(piece);
        current = '';
      }
      continue;
    }

    if (ch === '\n') {
      if (quoteDepth === 0) {
        const piece = current.trim();
        if (piece) sentences.push(piece);
        current = '';
      } else {
        current += ch;
      }
      continue;
    }

    current += ch;

    const isTerminator = ch === '。' || ch === '！' || ch === '？' || ch === '!' || ch === '?';
    const nextIsClosingOrTerminator =
      next === '」' || next === '』' || next === '）' || next === '！' || next === '？' || next === '!' || next === '?' || next === '。';

    if (isTerminator && quoteDepth === 0 && !nextIsClosingOrTerminator) {
      const piece = current.trim();
      if (piece) sentences.push(piece);
      current = '';
    }
  }

  const tail = current.trim();
  if (tail) sentences.push(tail);

  return sentences.length > 0 ? sentences : [trimmed];
}

/**
 * Given a full NVL block and a character offset (or target surface word), extracts:
 * - the exact sentence containing the clicked word
 * - surrounding `contextBefore` / `contextAfter` sentences for LLM translation & Subtext analysis
 */
export function extractMiningSentenceContext(
  fullLineText: string,
  targetSurface: string,
  previousLines: string[] = [],
  followingLines: string[] = []
): {
  sentence: string;
  contextBefore: string[];
  contextAfter: string[];
} {
  const sentences = splitIntoVnSentences(fullLineText);
  if (sentences.length <= 1) {
    return {
      sentence: fullLineText.trim(),
      contextBefore: previousLines.slice(-3),
      contextAfter: followingLines.slice(0, 2),
    };
  }

  const idx = Math.max(
    0,
    sentences.findIndex((s) => targetSurface && s.includes(targetSurface))
  );

  const beforeInBlock = sentences.slice(0, idx);
  const afterInBlock = sentences.slice(idx + 1);

  return {
    sentence: sentences[idx],
    contextBefore: [...previousLines, ...beforeInBlock].slice(-3),
    contextAfter: [...afterInBlock, ...followingLines].slice(0, 2),
  };
}

/**
 * Parses payloads from common Japanese VN texthookers (Agent, Textractor WebSocket,
 * LunaTranslator, or raw plain text).
 */
export function parseTexthookerMessage(rawPayload: string): string {
  const trimmed = rawPayload.trim();
  if (!trimmed) return '';

  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      const candidate =
        parsed.sentence ??
        parsed.text ??
        parsed.line ??
        parsed.content ??
        parsed.message;
      if (typeof candidate === 'string') {
        return candidate;
      }
    } catch {
      // Not valid JSON — treat as raw text
    }
  }

  return trimmed;
}

/**
 * Computes active reading speed (chars/hour) from timestamped VN lines,
 * discounting AFK gaps longer than `maxIdleGapMs` (default: 90 seconds).
 */
export function computeReadingSpeed(
  lines: Array<{ text: string; receivedAtMs: number }>,
  maxIdleGapMs = 90_000
): { totalChars: number; activeMinutes: number; charsPerHour: number } {
  let totalChars = 0;
  let activeMs = 0;

  for (let i = 0; i < lines.length; i++) {
    totalChars += countJapaneseChars(lines[i].text);
    if (i > 0) {
      const gap = lines[i].receivedAtMs - lines[i - 1].receivedAtMs;
      if (gap > 0 && gap <= maxIdleGapMs) {
        activeMs += gap;
      }
    }
  }

  // Give at least a small floor for a brand-new session with multiple lines
  const activeMinutes = activeMs / 60_000;
  const charsPerHour =
    activeMs >= 5_000 ? Math.round((totalChars / activeMs) * 3_600_000) : 0;

  return {
    totalChars,
    activeMinutes: Math.round(activeMinutes * 10) / 10,
    charsPerHour,
  };
}

/**
 * Curated 魔法使いの夜-inspired sample NVL passages so users can immediately test
 * tokenization, furigana, NVL sentence splitting, lookup, and Anki mining before hooking the game.
 */
export const SAMPLE_MAHOYO_PASSAGES: Array<{ speaker?: string; text: string }> = [
  {
    text: '坂道を登りきった先にある古びた洋館は、夜の闇に溶け込むように静まり返っていた。街灯の届かない木立の奥で、古い時計の針だけが正確に時を刻んでいる。',
  },
  {
    speaker: '青子',
    text: '「ちょっと待ってよ。まさか今の今まで、本当に何の事情も知らなかったってわけ？」',
  },
  {
    speaker: '有珠',
    text: '「余計な詮索は控えなさい。ここは魔術師の領分であって、部外者が軽々しく踏み込んでいい場所ではないわ。」',
  },
  {
    text: '冷たい夜風が頬を撫でる。遠い街の明かりが霧の向こうで滲み、まるで別の世界を覗き見ているかのような錯覚を覚えた。',
  },
];
