import type { SubtitleLine } from '../types';

/**
 * Parses .srt, .vtt, .ass (Advanced SubStation Alpha), or TTML/DFXP XML (Netflix)
 * subtitle files into sorted SubtitleLine[] with start/end times in seconds.
 */
export function parseSubtitleFile(content: string): SubtitleLine[] {
  const normalized = content.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');

  if (isTtmlContent(normalized)) {
    return parseTtmlSubtitle(normalized);
  }

  if (normalized.includes('[Events]') && /^Dialogue:/m.test(normalized)) {
    return parseAssFile(normalized);
  }

  return parseSrtOrVtt(normalized);
}

function isTtmlContent(normalized: string): boolean {
  const head = normalized.slice(0, 1200);
  return /<tt(?:\s|>)/i.test(head) || (/<(?:[a-z0-9_-]+:)?tt(?:\s|>)/i.test(head) && /<p(?:\s|>)/i.test(normalized));
}

function parseSrtOrVtt(normalized: string): SubtitleLine[] {
  const blocks = normalized.split(/\n{2,}/);
  const lines: SubtitleLine[] = [];

  for (const block of blocks) {
    const rawLines = block
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);

    if (rawLines.length === 0) continue;
    if (rawLines[0].startsWith('WEBVTT') || rawLines[0].startsWith('NOTE')) continue;

    const tsIdx = rawLines.findIndex((l) => l.includes('-->'));
    if (tsIdx === -1) continue;

    const tsLine = rawLines[tsIdx];
    const [startRaw, endRaw] = tsLine.split('-->').map((s) => s.trim().split(/\s+/)[0]);
    const startSec = parseTimestamp(startRaw);
    const endSec = parseTimestamp(endRaw);
    if (startSec === null || endSec === null) continue;

    const text = decodeXmlEntities(
      rawLines
        .slice(tsIdx + 1)
        .join('\n')
        .replace(/<rt\b[^>]*>[\s\S]*?<\/rt>/gi, '')
        .replace(/<rp\b[^>]*>[\s\S]*?<\/rp>/gi, '')
        .replace(/<[^>]+>/g, '')
        .replace(/\{[^}]+\}/g, '')
    ).trim();

    if (!text) continue;

    lines.push({
      id: `file-${lines.length}-${Math.round(startSec * 1000)}`,
      text,
      timestampMs: Math.round(startSec * 1000),
      videoTimeSec: startSec,
      endTimeSec: endSec,
      source: 'file',
    });
  }

  return lines.sort((a, b) => (a.videoTimeSec ?? 0) - (b.videoTimeSec ?? 0));
}

function parseAssFile(normalized: string): SubtitleLine[] {
  const rawLines = normalized.split('\n');
  const lines: SubtitleLine[] = [];

  for (const raw of rawLines) {
    if (!raw.startsWith('Dialogue:')) continue;
    // Format: Dialogue: Layer,Start,End,Style,Name,MarginL,MarginR,MarginV,Effect,Text
    const body = raw.slice('Dialogue:'.length).trim();
    const parts = body.split(',');
    if (parts.length < 10) continue;

    const startSec = parseTimestamp(parts[1].trim());
    const endSec = parseTimestamp(parts[2].trim());
    if (startSec === null || endSec === null) continue;

    const rawText = parts.slice(9).join(',');
    const text = rawText
      .replace(/\{[^}]+\}/g, '') // strip ASS override tags
      .replace(/\\N|\\n/g, '\n')
      .replace(/\\h/g, ' ')
      .trim();

    if (!text) continue;

    lines.push({
      id: `ass-${lines.length}-${Math.round(startSec * 1000)}`,
      text,
      timestampMs: Math.round(startSec * 1000),
      videoTimeSec: startSec,
      endTimeSec: endSec,
      source: 'file',
    });
  }

  return lines.sort((a, b) => (a.videoTimeSec ?? 0) - (b.videoTimeSec ?? 0));
}

function parseTimestamp(raw: string): number | null {
  if (!raw) return null;
  const cleaned = raw.replace(',', '.');
  const parts = cleaned.split(':');
  if (parts.length === 3) {
    const h = Number(parts[0]);
    const m = Number(parts[1]);
    const s = Number(parts[2]);
    if (Number.isNaN(h) || Number.isNaN(m) || Number.isNaN(s)) return null;
    return h * 3600 + m * 60 + s;
  }
  if (parts.length === 2) {
    const m = Number(parts[0]);
    const s = Number(parts[1]);
    if (Number.isNaN(m) || Number.isNaN(s)) return null;
    return m * 60 + s;
  }
  return null;
}

interface XmlElementNode {
  type: 'element';
  tag: string;
  localName: string;
  attrs: Record<string, string>;
  children: XmlNode[];
}

interface XmlTextNode {
  type: 'text';
  value: string;
}

type XmlNode = XmlElementNode | XmlTextNode;

function decodeXmlEntities(text: string): string {
  if (!text.includes('&')) return text;
  return text.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/g, (full, entity: string) => {
    switch (entity) {
      case 'amp':
        return '&';
      case 'lt':
        return '<';
      case 'gt':
        return '>';
      case 'quot':
        return '"';
      case 'apos':
        return "'";
      case 'nbsp':
        return ' ';
      default: {
        if (entity.startsWith('#x') || entity.startsWith('#X')) {
          const code = Number.parseInt(entity.slice(2), 16);
          return Number.isFinite(code) && code > 0 && code <= 0x10ffff
            ? String.fromCodePoint(code)
            : full;
        }
        if (entity.startsWith('#')) {
          const code = Number.parseInt(entity.slice(1), 10);
          return Number.isFinite(code) && code > 0 && code <= 0x10ffff
            ? String.fromCodePoint(code)
            : full;
        }
        return full;
      }
    }
  });
}

function parseXmlAttributes(rawAttrs: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrRegex = /([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let match: RegExpExecArray | null;
  while ((match = attrRegex.exec(rawAttrs)) !== null) {
    const name = match[1].toLowerCase();
    const val = decodeXmlEntities(match[2] ?? match[3] ?? '');
    attrs[name] = val;
    const colonIdx = name.indexOf(':');
    if (colonIdx !== -1) {
      const local = name.slice(colonIdx + 1);
      if (!(local in attrs)) {
        attrs[local] = val;
      }
    }
  }
  return attrs;
}

function parseLightweightXml(xml: string): XmlElementNode {
  const root: XmlElementNode = {
    type: 'element',
    tag: '__root__',
    localName: '__root__',
    attrs: {},
    children: [],
  };
  const stack: XmlElementNode[] = [root];

  // Strip XML comments, processing instructions, and DOCTYPE declarations first
  const cleaned = xml
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<\?[\s\S]*?\?>/g, '')
    .replace(/<!DOCTYPE[\s\S]*?>/gi, '');

  const tokenRegex = /<!\[CDATA\[([\s\S]*?)\]\]>|<(\/?)([a-zA-Z_][\w:.-]*)((?:\s+[^<>]*?)?)(\/?)>|([^<]+)/g;
  let match: RegExpExecArray | null;

  while ((match = tokenRegex.exec(cleaned)) !== null) {
    const current = stack[stack.length - 1];
    if (match[1] !== undefined) {
      current.children.push({ type: 'text', value: match[1] });
    } else if (match[6] !== undefined) {
      current.children.push({ type: 'text', value: decodeXmlEntities(match[6]) });
    } else if (match[3] !== undefined) {
      const isClosing = match[2] === '/';
      const rawTag = match[3];
      const tag = rawTag.toLowerCase();
      const colonIdx = tag.indexOf(':');
      const localName = colonIdx !== -1 ? tag.slice(colonIdx + 1) : tag;
      const isSelfClosing = match[5] === '/';

      if (isClosing) {
        for (let i = stack.length - 1; i >= 1; i--) {
          if (stack[i].localName === localName || stack[i].tag === tag) {
            stack.length = i;
            break;
          }
        }
      } else {
        const node: XmlElementNode = {
          type: 'element',
          tag,
          localName,
          attrs: match[4] ? parseXmlAttributes(match[4]) : {},
          children: [],
        };
        current.children.push(node);
        if (!isSelfClosing && localName !== 'br') {
          stack.push(node);
        }
      }
    }
  }

  return root;
}

function parseTtmlTimestamp(raw: string | undefined, tickRate: number, frameRate: number): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  // Offset time expressions: 123450000t, 12.5s, 12500ms, 1.5m, 0.5h, 240f
  const offsetMatch = /^(\d+(?:\.\d+)?)(ms|t|s|m|h|f)$/i.exec(trimmed);
  if (offsetMatch) {
    const val = Number(offsetMatch[1]);
    if (!Number.isFinite(val)) return null;
    const unit = offsetMatch[2].toLowerCase();
    switch (unit) {
      case 't':
        return val / tickRate;
      case 'ms':
        return val / 1000;
      case 's':
        return val;
      case 'm':
        return val * 60;
      case 'h':
        return val * 3600;
      case 'f':
        return val / frameRate;
    }
  }

  // Clock time with frames: HH:MM:SS:FF or HH:MM:SS:FF.sub
  const frameClockMatch = /^(\d+):(\d{1,2}):(\d{1,2}):(\d+(?:\.\d+)?)$/.exec(trimmed);
  if (frameClockMatch) {
    const h = Number(frameClockMatch[1]);
    const m = Number(frameClockMatch[2]);
    const s = Number(frameClockMatch[3]);
    const f = Number(frameClockMatch[4]);
    if ([h, m, s, f].some((n) => !Number.isFinite(n))) return null;
    return h * 3600 + m * 60 + s + f / frameRate;
  }

  return parseTimestamp(trimmed);
}

function collectElementsByLocalName(node: XmlElementNode, target: string, out: XmlElementNode[] = []): XmlElementNode[] {
  for (const child of node.children) {
    if (child.type !== 'element') continue;
    if (child.localName === target) {
      out.push(child);
    }
    collectElementsByLocalName(child, target, out);
  }
  return out;
}

function isRubyTextAttrValue(val: string | undefined): boolean {
  if (!val) return false;
  const lower = val.trim().toLowerCase();
  return lower === 'text' || lower === 'textcontainer';
}

/**
 * Parses Netflix TTML / DFXP / IMSC1.1 XML subtitles into sorted SubtitleLine[].
 * Automatically strips TTML2 ruby furigana (<span tts:ruby="text"> / ruby styles / <rt>)
 * so kanji words are never concatenated with their readings (e.g. "漢字かんじ").
 */
export function parseTtmlSubtitle(xml: string): SubtitleLine[] {
  const normalized = xml.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const root = parseLightweightXml(normalized);

  const ttNode = collectElementsByLocalName(root, 'tt')[0] ?? root;
  const rawTickRate = Number(ttNode.attrs['ttp:tickrate'] ?? ttNode.attrs['tickrate']);
  const tickRate = Number.isFinite(rawTickRate) && rawTickRate > 0 ? rawTickRate : 10_000_000;

  const rawFrameRate = Number(ttNode.attrs['ttp:framerate'] ?? ttNode.attrs['framerate']);
  let frameRate = Number.isFinite(rawFrameRate) && rawFrameRate > 0 ? rawFrameRate : 24;
  const rawMultiplier = (ttNode.attrs['ttp:frameratemultiplier'] ?? ttNode.attrs['frameratemultiplier'] ?? '').trim();
  if (rawMultiplier) {
    const multParts = rawMultiplier.split(/\s+/).map(Number);
    if (multParts.length === 2 && multParts[0] > 0 && multParts[1] > 0) {
      frameRate = (frameRate * multParts[0]) / multParts[1];
    }
  }

  // Collect all style IDs that mark ruby reading text (tts:ruby="text" / "textContainer")
  const styleNodes = collectElementsByLocalName(root, 'style');
  const styleInheritance = new Map<string, string[]>();
  const rubyTextStyleIds = new Set<string>();

  for (const styleEl of styleNodes) {
    const id = (styleEl.attrs['xml:id'] ?? styleEl.attrs['id'] ?? '').trim();
    if (!id) continue;
    if (isRubyTextAttrValue(styleEl.attrs['tts:ruby'] ?? styleEl.attrs['ruby'])) {
      rubyTextStyleIds.add(id);
    }
    const parentStyles = (styleEl.attrs['style'] ?? '').trim().split(/\s+/).filter(Boolean);
    if (parentStyles.length > 0) {
      styleInheritance.set(id, parentStyles);
    }
  }

  // Propagate ruby text flag across inherited styles
  let changed = true;
  while (changed) {
    changed = false;
    for (const [id, parents] of styleInheritance.entries()) {
      if (rubyTextStyleIds.has(id)) continue;
      if (parents.some((p) => rubyTextStyleIds.has(p))) {
        rubyTextStyleIds.add(id);
        changed = true;
      }
    }
  }

  const isRubyTextElement = (el: XmlElementNode): boolean => {
    if (el.localName === 'rt' || el.localName === 'rp') return true;
    if (isRubyTextAttrValue(el.attrs['tts:ruby'] ?? el.attrs['ruby'])) return true;
    const styleRefs = (el.attrs['style'] ?? '').trim().split(/\s+/).filter(Boolean);
    return styleRefs.some((ref) => rubyTextStyleIds.has(ref));
  };

  const extractText = (node: XmlElementNode): string => {
    let out = '';
    for (const child of node.children) {
      if (child.type === 'text') {
        // Collapse XML source formatting newlines/indentation without merging intentional spaces
        const cleaned = child.value.replace(/\s*\n\s*/g, '');
        out += cleaned;
      } else if (child.localName === 'br') {
        out += '\n';
      } else if (!isRubyTextElement(child)) {
        out += extractText(child);
      }
    }
    return out;
  };

  const bodyNode = collectElementsByLocalName(root, 'body')[0] ?? root;
  const pEntries: Array<{ node: XmlElementNode; parentOffsetSec: number }> = [];

  const collectParagraphsWithOffset = (node: XmlElementNode, inheritedOffsetSec: number) => {
    const localBegin =
      node.localName === 'body' || node.localName === 'div'
        ? parseTtmlTimestamp(node.attrs['begin'], tickRate, frameRate)
        : null;
    const nextOffsetSec = inheritedOffsetSec + (localBegin ?? 0);

    for (const child of node.children) {
      if (child.type !== 'element') continue;
      if (child.localName === 'p') {
        pEntries.push({ node: child, parentOffsetSec: nextOffsetSec });
      } else {
        collectParagraphsWithOffset(child, nextOffsetSec);
      }
    }
  };
  collectParagraphsWithOffset(bodyNode, 0);

  const lines: SubtitleLine[] = [];
  const seen = new Set<string>();

  for (const { node: p, parentOffsetSec } of pEntries) {
    const rawStartSec = parseTtmlTimestamp(p.attrs['begin'], tickRate, frameRate);
    if (rawStartSec === null) continue;
    const startSec = parentOffsetSec + rawStartSec;

    const rawEndSec = parseTtmlTimestamp(p.attrs['end'], tickRate, frameRate);
    let endSec = rawEndSec !== null ? parentOffsetSec + rawEndSec : null;
    if (endSec === null && p.attrs['dur']) {
      const durSec = parseTtmlTimestamp(p.attrs['dur'], tickRate, frameRate);
      if (durSec !== null) {
        endSec = startSec + durSec;
      }
    }
    if (endSec === null || endSec <= startSec) {
      endSec = startSec + 3.5;
    }

    const text = extractText(p)
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .join('\n')
      .trim();

    if (!text) continue;

    const dedupeKey = `${Math.round(startSec * 1000)}:${Math.round(endSec * 1000)}:${text}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    lines.push({
      id: `ttml-${lines.length}-${Math.round(startSec * 1000)}`,
      text,
      timestampMs: Math.round(startSec * 1000),
      videoTimeSec: startSec,
      endTimeSec: endSec,
      source: 'file',
    });
  }

  return lines.sort((a, b) => (a.videoTimeSec ?? 0) - (b.videoTimeSec ?? 0));
}

/**
 * Finds the first active subtitle at a given video time in seconds.
 */
export function findSubtitleAtTime(
  subtitles: SubtitleLine[],
  timeSec: number,
  offsetSec = 0
): SubtitleLine | null {
  const active = findActiveSubtitlesAtTime(subtitles, timeSec, offsetSec);
  return active[0] ?? null;
}

/**
 * Binary-searches a start-time-sorted subtitle list for the index of the last cue whose
 * start time is <= `timeSec` (the transcript line at/near the video playhead). Returns 0
 * when no cue starts before `timeSec`. Used by the sidebar subtitle browser to anchor its
 * rendered window around the current playback position.
 */
export function findCueIndexNearTime(subtitles: SubtitleLine[], timeSec: number): number {
  if (subtitles.length === 0) return 0;
  let lo = 0;
  let hi = subtitles.length - 1;
  let ans = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const start = subtitles[mid].videoTimeSec ?? 0;
    if (start <= timeSec) {
      ans = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return ans;
}

/**
 * Finds all active subtitles at a given video time (applying sync offsetSec).
 * When 2 characters speak simultaneously in .srt/.ass, returns up to 2 overlapping cues
 * so they render cleanly as Top + Bottom rows!
 */
export function findActiveSubtitlesAtTime(
  subtitles: SubtitleLine[],
  timeSec: number,
  offsetSec = 0
): SubtitleLine[] {
  if (subtitles.length === 0) return [];
  const adjustedTime = timeSec - offsetSec;
  const active: SubtitleLine[] = [];

  for (const sub of subtitles) {
    const start = sub.videoTimeSec ?? 0;
    const end = sub.endTimeSec ?? start + 4;
    if (start > adjustedTime) break; // sorted by start time
    if (adjustedTime >= start && adjustedTime <= end) {
      active.push(sub);
    }
  }

  return active.slice(-2);
}

/**
 * Formats SubtitleLine[] into a standard .srt file string.
 */
export function formatSubtitlesToSrt(cues: SubtitleLine[]): string {
  return cues
    .map((cue, idx) => {
      const start = cue.videoTimeSec ?? cue.timestampMs / 1000;
      const end = cue.endTimeSec ?? start + 3.5;
      return `${idx + 1}\n${formatSrtTimestamp(start)} --> ${formatSrtTimestamp(end)}\n${cue.text.trim()}`;
    })
    .join('\n\n');
}

function formatSrtTimestamp(sec: number): string {
  const safe = Math.max(0, sec);
  const hours = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = Math.floor(safe % 60);
  const ms = Math.round((safe - Math.floor(safe)) * 1000);
  return (
    `${String(hours).padStart(2, '0')}:` +
    `${String(mins).padStart(2, '0')}:` +
    `${String(secs).padStart(2, '0')},` +
    `${String(Math.min(999, ms)).padStart(3, '0')}`
  );
}
