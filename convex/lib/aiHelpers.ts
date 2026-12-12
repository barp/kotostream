export interface TranslationContextInput {
  targetWord?: string;
  contextBefore?: string[];
  contextAfter?: string[];
  showTitle?: string;
}

export interface ParsedSubtextFields {
  whoToWhom: string;
  registerShift: string;
  whyItStings: string;
  literalVsActual?: string;
}

export type OpenRouterUserContent =
  | string
  | Array<
      | { type: 'text'; text: string }
      | { type: 'image_url'; image_url: { url: string } }
    >;

export const MAX_SUBTEXT_SCREENSHOT_CHARS = 600_000;

export interface SpeakerSegment {
  speaker: number;
  text: string;
}

export function buildTranslationSystemPrompt(targetLang: string): string {
  return [
    `You are an expert Japanese-to-${targetLang} anime and media subtitle translator.`,
    `Translate ONLY the "Target line to translate" into natural, idiomatic ${targetLang} that matches the speaker's tone and scene.`,
    `- Use the surrounding dialogue context (if provided) to accurately infer omitted Japanese subjects, pronouns, objects, and nuance.`,
    `- Never include or translate the surrounding context lines in your output.`,
    `- Preserve colloquial speech, slang, idioms, and the exact contextual sense of any target vocabulary word rather than translating literally.`,
    `- Output ONLY the final translation text—no quotes, no explanations, no romaji, and no prefixes.`,
  ].join('\n');
}

export function buildTranslationUserPrompt(sentence: string, ctx: TranslationContextInput): string {
  const parts: string[] = [];
  if (ctx.showTitle?.trim()) {
    parts.push(`Show: ${ctx.showTitle.trim()}`);
  }
  const before = (ctx.contextBefore ?? []).map((l) => l.trim()).filter(Boolean).slice(-3);
  if (before.length > 0) {
    parts.push(`Previous dialogue (context only, do not translate):\n${before.map((l) => `- ${l}`).join('\n')}`);
  }
  parts.push(`Target line to translate:\n${sentence.trim()}`);
  const after = (ctx.contextAfter ?? []).map((l) => l.trim()).filter(Boolean).slice(0, 1);
  if (after.length > 0) {
    parts.push(`Next dialogue (context only, do not translate):\n${after.map((l) => `- ${l}`).join('\n')}`);
  }
  if (ctx.targetWord?.trim()) {
    parts.push(`Target vocabulary word: ${ctx.targetWord.trim()}`);
  }
  return parts.join('\n\n');
}

export function cleanLlmTranslation(raw: string): string {
  let text = raw.trim();
  text = text.replace(/^(?:translation|english|output)\s*:\s*/i, '').trim();
  if (
    (text.startsWith('"') && text.endsWith('"')) ||
    (text.startsWith('“') && text.endsWith('”')) ||
    (text.startsWith('「') && text.endsWith('」'))
  ) {
    text = text.slice(1, -1).trim();
  }
  return text;
}

/**
 * Computes a deterministic SHA-256 hex cache key for a translation request.
 */
export async function computeTranslationCacheKey(params: {
  sentence: string;
  targetLang: string;
  model: string;
  ctx: TranslationContextInput;
}): Promise<string> {
  const normalized = JSON.stringify({
    s: params.sentence.trim(),
    l: params.targetLang.trim().toLowerCase(),
    m: params.model.trim(),
    w: params.ctx.targetWord?.trim() ?? '',
    b: (params.ctx.contextBefore ?? []).map((x) => x.trim()).filter(Boolean).slice(-3),
    a: (params.ctx.contextAfter ?? []).map((x) => x.trim()).filter(Boolean).slice(0, 1),
    t: params.ctx.showTitle?.trim() ?? '',
  });
  const bytes = new TextEncoder().encode(normalized);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export function isDedicatedSttModel(model: string): boolean {
  const m = model.toLowerCase();
  return (
    m.includes('whisper') ||
    m.includes('scribe') ||
    m.includes('transcribe') ||
    m.includes('-stt') ||
    m.includes('/stt')
  );
}

export function normalizeAudioFormat(mimeType: string): 'ogg' | 'wav' | 'mp3' | 'm4a' | 'webm' {
  const lower = mimeType.toLowerCase();
  if (lower.includes('ogg')) return 'ogg';
  if (lower.includes('wav')) return 'wav';
  if (lower.includes('mp3') || lower.includes('mpeg')) return 'mp3';
  if (lower.includes('mp4') || lower.includes('m4a')) return 'm4a';
  return 'webm';
}

export function parseDiarizedLlmResponse(raw: string): { text: string; segments?: SpeakerSegment[] } {
  const trimmed = raw
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  if (!trimmed || trimmed === '[]' || trimmed === '""') {
    return { text: '' };
  }

  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (Array.isArray(parsed)) {
      const grouped: SpeakerSegment[] = [];
      for (const item of parsed) {
        if (!item || typeof item !== 'object') continue;
        const rec = item as { speaker?: unknown; text?: unknown };
        const text = typeof rec.text === 'string' ? rec.text.trim() : '';
        if (!text) continue;
        const speaker = typeof rec.speaker === 'number' ? rec.speaker : Number(rec.speaker) || 1;
        const last = grouped[grouped.length - 1];
        if (last && last.speaker === speaker) {
          last.text += text;
        } else {
          grouped.push({ speaker, text });
        }
      }
      if (grouped.length > 0) {
        const sliced = grouped.slice(-2);
        return {
          text: sliced.map((s) => s.text).join('\n'),
          segments: sliced,
        };
      }
      return { text: '' };
    }
  } catch {
    // Fall back to plain line splitting
  }

  const lines = trimmed
    .split(/\r?\n+/)
    .map((l) => l.replace(/^(?:Speaker\s*\d+|話者\s*\d+)\s*[:：]\s*/i, '').trim())
    .filter(Boolean)
    .slice(-2);

  if (lines.length >= 2) {
    const segments = lines.map((line, idx) => ({ speaker: idx + 1, text: line }));
    return { text: lines.join('\n'), segments };
  }

  return { text: lines[0] ?? '' };
}

const EXACT_HALLUCINATIONS = new Set([
  'ご視聴ありがとうございました',
  'ご視聴ありがとうございます',
  '視聴ありがとうございました',
  'チャンネル登録お願いします',
  'チャンネル登録よろしくお願いします',
  '高評価お願いします',
  '字幕作成',
  '字幕',
  'おやすみなさい',
  'ありがとうございました',
  'ありがとうございます',
  'お疲れ様でした',
  'それではまた次回お会いしましょう',
  'また次の動画でお会いしましょう',
  '最後までご視聴いただきありがとうございました',
  'MBCニュース',
  'Amara.org',
  '...',
  '…',
  '。',
  '、',
]);

const HALLUCINATION_PATTERNS: RegExp[] = [
  /ご視聴(いただき)?ありがとうございま(した|す)/,
  /チャンネル登録.*お願い/,
  /高評価.*お願い/,
  /字幕(制作|作成|提供)/,
  /翻訳.*字幕/,
  /Amara\.org/i,
  /Subtitles by/i,
  /^\s*[♪♫🎵🎶\s.,!?。、！？…・\-ー]+\s*$/,
];

export function isLikelyHallucination(text: string, rms?: number): boolean {
  const normalized = text.trim().replace(/[。、！!？?\s]+$/g, '');
  if (!normalized) return true;

  if (EXACT_HALLUCINATIONS.has(normalized)) {
    if (
      (normalized === 'ありがとうございます' ||
        normalized === 'ありがとうございました' ||
        normalized === 'おやすみなさい' ||
        normalized === 'お疲れ様でした') &&
      rms !== undefined &&
      rms > 0.035
    ) {
      return false;
    }
    return true;
  }

  for (const pattern of HALLUCINATION_PATTERNS) {
    if (pattern.test(text)) return true;
  }

  if (/(.)\1{6,}/.test(normalized)) return true;
  if (/(.{2,8})\1{3,}/.test(normalized)) return true;

  return false;
}

const VALID_IMAGE_DATA_URL_PREFIX_RE = /^data:image\/(?:webp|jpeg|jpg|png);base64,/i;

/**
 * Validates and caps an optional screenshot data URL for multimodal subtext requests.
 * Returns `undefined` if missing, malformed, unsupported MIME type, or larger than ~600KB.
 */
export function sanitizeScreenshotDataUrl(raw?: string): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_SUBTEXT_SCREENSHOT_CHARS) {
    return undefined;
  }
  if (!VALID_IMAGE_DATA_URL_PREFIX_RE.test(trimmed)) {
    return undefined;
  }
  const commaIdx = trimmed.indexOf(',');
  if (commaIdx < 0 || trimmed.length <= commaIdx + 1) {
    return undefined;
  }
  return trimmed;
}

/**
 * Computes a deterministic cache key for Subtext Lens requests, prefixed with `subtext:v1:`
 * so it is isolated from regular sentence translations in `translationCache`.
 */
export async function computeSubtextCacheKey(params: {
  sentence: string;
  targetLang: string;
  model: string;
  ctx: TranslationContextInput;
  screenshotDataUrl?: string;
}): Promise<string> {
  const cleanScreenshot = sanitizeScreenshotDataUrl(params.screenshotDataUrl);
  let screenshotFingerprint = '';
  if (cleanScreenshot) {
    const mid = Math.floor(cleanScreenshot.length / 2);
    screenshotFingerprint = `${cleanScreenshot.length}:${cleanScreenshot.slice(0, 64)}:${cleanScreenshot.slice(mid, mid + 64)}:${cleanScreenshot.slice(-64)}`;
  }

  const normalized = JSON.stringify({
    v: 1,
    s: params.sentence.trim(),
    l: params.targetLang.trim().toLowerCase(),
    m: params.model.trim(),
    w: params.ctx.targetWord?.trim() ?? '',
    b: (params.ctx.contextBefore ?? []).map((x) => x.trim()).filter(Boolean).slice(-3),
    a: (params.ctx.contextAfter ?? []).map((x) => x.trim()).filter(Boolean).slice(0, 2),
    t: params.ctx.showTitle?.trim() ?? '',
    img: screenshotFingerprint,
  });

  const bytes = new TextEncoder().encode(normalized);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  const hex = Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  return `subtext:v1:${hex}`;
}

export function buildSubtextSystemPrompt(targetLang: string): string {
  return [
    `You are a razor-sharp Japanese pragmatics and anime/drama subtext analyst writing in ${targetLang}.`,
    `Analyze the social dynamics, register choices, and unspoken emotional punch of the target Japanese line using the surrounding dialogue and scene frame (if attached).`,
    `Respond with ONLY a valid JSON object matching this exact schema (no markdown code fences, no extra prose):`,
    `{`,
    `  "whoToWhom": "Speaker -> listener relationship & power dynamic in 1 crisp sentence.",`,
    `  "registerShift": "Exact speech level or register choice (e.g. drop from keigo to tameguchi, icy politeness, rough particle) and what it signals in 1 crisp sentence.",`,
    `  "whyItStings": "The unspoken subtext, emotional weight, or why this exact phrasing hits hard in the scene in 1-2 crisp sentences.",`,
    `  "literalVsActual": "Concise contrast of literal meaning vs. what the speaker actually means."`,
    `}`,
    `Rules:`,
    `- Zero fluff, zero textbook lectures, zero filler openings.`,
    `- Cite specific Japanese particles, pronouns, or endings from the target line when relevant.`,
    `- Every value must be a concise plain-text string in ${targetLang}.`,
  ].join('\n');
}

export function buildSubtextUserPrompt(
  sentence: string,
  ctx: TranslationContextInput,
  hasScreenshot = false
): string {
  const parts: string[] = [];
  if (ctx.showTitle?.trim()) {
    parts.push(`Show: ${ctx.showTitle.trim()}`);
  }
  const before = (ctx.contextBefore ?? []).map((l) => l.trim()).filter(Boolean).slice(-3);
  if (before.length > 0) {
    parts.push(`Previous dialogue:\n${before.map((l) => `- ${l}`).join('\n')}`);
  }
  parts.push(`Target line:\n${sentence.trim()}`);
  const after = (ctx.contextAfter ?? []).map((l) => l.trim()).filter(Boolean).slice(0, 2);
  if (after.length > 0) {
    parts.push(`Next dialogue:\n${after.map((l) => `- ${l}`).join('\n')}`);
  }
  if (ctx.targetWord?.trim()) {
    parts.push(`Highlighted word/phrase: ${ctx.targetWord.trim()}`);
  }
  if (hasScreenshot) {
    parts.push(
      `A video frame from this exact moment is attached—use facial expressions, posture, framing, and setting to sharpen who is speaking to whom and the emotional subtext.`
    );
  }
  return parts.join('\n\n');
}

export function buildSubtextUserMessageContent(
  sentence: string,
  ctx: TranslationContextInput,
  screenshotDataUrl?: string
): OpenRouterUserContent {
  const cleanScreenshot = sanitizeScreenshotDataUrl(screenshotDataUrl);
  const textPrompt = buildSubtextUserPrompt(sentence, ctx, Boolean(cleanScreenshot));
  if (!cleanScreenshot) {
    return textPrompt;
  }
  return [
    { type: 'text', text: textPrompt },
    { type: 'image_url', image_url: { url: cleanScreenshot } },
  ];
}

function readStringField(obj: Record<string, unknown>, keys: string[]): string {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim()) {
      return val.trim();
    }
  }
  return '';
}

function extractSubtextFromRecord(rec: Record<string, unknown>): ParsedSubtextFields | null {
  const whoToWhom = readStringField(rec, ['whoToWhom', 'who_to_whom', 'speakerDynamic']);
  const registerShift = readStringField(rec, ['registerShift', 'register_shift', 'register']);
  const whyItStings = readStringField(rec, ['whyItStings', 'why_it_stings', 'subtext']);
  const literalVsActual = readStringField(rec, ['literalVsActual', 'literal_vs_actual', 'literalVsSubtext']);

  if (!whoToWhom && !registerShift && !whyItStings && !literalVsActual) {
    return null;
  }

  const parsed: ParsedSubtextFields = {
    whoToWhom: whoToWhom || 'Inferred from dialogue context',
    registerShift: registerShift || 'Subtle register cue',
    whyItStings: whyItStings || literalVsActual || 'Nuanced conversational subtext.',
  };
  if (literalVsActual) {
    parsed.literalVsActual = literalVsActual;
  }
  return parsed;
}

/**
 * Robustly parses Subtext Lens JSON from LLM output.
 * Handles clean JSON, markdown code fences, prose-wrapped JSON objects,
 * labeled plain-text responses, and gracefully degrades malformed text without throwing.
 */
export function parseSubtextJson(raw: string): ParsedSubtextFields {
  const stripped = raw
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  if (!stripped) {
    return { whoToWhom: '', registerShift: '', whyItStings: '' };
  }

  // 1. Direct JSON parse or outermost `{...}` object extraction
  const candidates: string[] = [stripped];
  const firstBrace = stripped.indexOf('{');
  const lastBrace = stripped.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    const sliced = stripped.slice(firstBrace, lastBrace + 1);
    if (sliced !== stripped) {
      candidates.push(sliced);
    }
  }

  for (const candidate of candidates) {
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const extracted = extractSubtextFromRecord(parsed as Record<string, unknown>);
        if (extracted) {
          return extracted;
        }
      }
    } catch {
      // Try next candidate or fallback parser
    }
  }

  // 2. Fallback: extract labeled plain-text lines (e.g. "Who to whom: ...")
  const labelMap: Record<string, string> = {};
  for (const line of stripped.split(/\r?\n+/)) {
    const cleanLine = line.replace(/^[-*•\d.)\s]+/, '').trim();
    const match = cleanLine.match(
      /^(who\s*to\s*whom|whoToWhom|register\s*shift|registerShift|why\s*it\s*stings|whyItStings|literal\s*vs\.?\s*actual|literalVsActual)\s*[:：\-]\s*(.+)$/i
    );
    if (!match) continue;
    const key = match[1].toLowerCase().replace(/[^a-z]/g, '');
    const value = match[2].trim().replace(/^["「]|["」]$/g, '').trim();
    if (value) {
      labelMap[key] = value;
    }
  }

  if (Object.keys(labelMap).length > 0) {
    const parsed: ParsedSubtextFields = {
      whoToWhom: labelMap.whotowhom || 'Inferred from dialogue context',
      registerShift: labelMap.registershift || 'Subtle register cue',
      whyItStings: labelMap.whyitstings || labelMap.literalvsactual || stripped.slice(0, 400),
    };
    if (labelMap.literalvsactual) {
      parsed.literalVsActual = labelMap.literalvsactual;
    }
    return parsed;
  }

  // 3. Final graceful fallback for unstructured / truncated output
  const compact = stripped.replace(/\s+/g, ' ').slice(0, 400);
  return {
    whoToWhom: 'Inferred from dialogue context',
    registerShift: 'Contextual speech register',
    whyItStings: compact,
  };
}
