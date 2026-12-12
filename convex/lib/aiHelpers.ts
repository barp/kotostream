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

export interface ParsedMonolingualGloss {
  glossJp: string;
  exampleJp?: string;
}

export interface MonolingualPromptInput {
  word: string;
  reading?: string;
  sentence: string;
  knownSample?: string[];
  knownCount?: number;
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

/**
 * Buckets a learner's known vocabulary count into a coarse tier for prompt difficulty
 * adaptation and shared `translationCache` hit-rate efficiency.
 */
export function getKnownVocabBand(knownCount?: number): string {
  if (knownCount === undefined || !Number.isFinite(knownCount) || knownCount < 0) {
    return 'general';
  }
  if (knownCount < 500) return 'n5_starter';
  if (knownCount < 1500) return 'n4_basic';
  if (knownCount < 3500) return 'n3_intermediate';
  if (knownCount < 7000) return 'n2_upper';
  return 'n1_advanced';
}

/**
 * Computes a deterministic cache key for i+0 monolingual Japanese gloss requests,
 * prefixed with `mono:v1:` so it is isolated from translations and subtext entries.
 */
export async function computeMonolingualCacheKey(params: {
  word: string;
  reading?: string;
  sentence: string;
  model: string;
  knownCount?: number;
}): Promise<string> {
  const normalized = JSON.stringify({
    v: 1,
    w: params.word.trim(),
    r: params.reading?.trim() ?? '',
    s: params.sentence.trim(),
    m: params.model.trim(),
    b: getKnownVocabBand(params.knownCount),
  });
  const bytes = new TextEncoder().encode(normalized);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  const hex = Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  return `mono:v1:${hex}`;
}

export function buildMonolingualSystemPrompt(knownCount?: number): string {
  const band = getKnownVocabBand(knownCount);
  const levelGuidance =
    band === 'n5_starter' || band === 'n4_basic'
      ? 'JLPT N5〜N4レベルのとてもやさしい基本語彙と短い文だけを使って説明してください。難しい漢語や硬い辞書表現は避けてください。'
      : band === 'n3_intermediate'
        ? 'JLPT N4〜N3レベルのわかりやすい日常日本語だけで説明してください。専門用語や難しい類義語は避けてください。'
        : '自然でわかりやすいやさしい日本語だけで簡潔に説明してください。循環定義（対象語をそのまま使うこと）は避けてください。';

  return [
    'あなたは日本語学習者向けの「i+0 モノリンガル（国語辞典）グロス」作成アシスタントです。',
    '与えられた文脈における対象語の意味を、英語やローマ字を一切使わず、日本語だけで短くわかりやすく説明してください。',
    levelGuidance,
    '出力は必ず次のスキーマの有効なJSONオブジェクトのみにしてください（Markdownのコードブロックや前置き・後書きは一切不要）：',
    '{',
    '  "glossJp": "この文脈での意味をやわらかい日本語1文（25〜70文字程度）で説明。",',
    '  "exampleJp": "同じ意味を使った自然で短い日本語の例文1文（任意）。"',
    '}',
    'ルール：',
    '- 英語・ローマ字・翻訳は一切含めないこと。',
    '- 対象語そのものを説明文の中で繰り返さず、よりやさしい言い換えで説明すること。',
    '- 必ず文脈の文における語義に合わせること。',
  ].join('\n');
}

export function buildMonolingualUserPrompt(params: MonolingualPromptInput): string {
  const parts: string[] = [];
  const word = params.word.trim();
  const reading = params.reading?.trim();
  parts.push(reading && reading !== word ? `対象語: ${word}（読み: ${reading}）` : `対象語: ${word}`);
  parts.push(`文脈の文: ${params.sentence.trim()}`);

  if (params.knownCount !== undefined && Number.isFinite(params.knownCount) && params.knownCount >= 0) {
    parts.push(`学習者の既知語数: 約${Math.floor(params.knownCount)}語（帯域: ${getKnownVocabBand(params.knownCount)}）`);
  }

  const sample = (params.knownSample ?? [])
    .map((w) => w.trim())
    .filter(Boolean)
    .slice(0, 40);
  if (sample.length > 0) {
    parts.push(`学習者が知っている語の例（このレベルのやさしい語で説明）: ${sample.join('、')}`);
  }

  return parts.join('\n');
}

function extractMonolingualFromRecord(rec: Record<string, unknown>): ParsedMonolingualGloss | null {
  const glossJp = readStringField(rec, [
    'glossJp',
    'gloss_jp',
    'gloss',
    'definitionJp',
    'definition',
    'meaningJp',
    'meaning',
    'explanation',
  ]);
  const exampleJp = readStringField(rec, [
    'exampleJp',
    'example_jp',
    'example',
    'sampleJp',
    'sample',
  ]);

  if (!glossJp) return null;

  return exampleJp ? { glossJp, exampleJp } : { glossJp };
}

/**
 * Robustly parses i+0 monolingual gloss JSON from LLM output.
 * Handles clean JSON, markdown code fences, prose-wrapped JSON, labeled plain text,
 * and plain Japanese text fallback without throwing.
 */
export function parseMonolingualGlossJson(raw: string): ParsedMonolingualGloss {
  const stripped = raw
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  if (!stripped) {
    return { glossJp: '' };
  }

  // 1. Direct JSON parse or outermost `{...}` extraction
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
        const extracted = extractMonolingualFromRecord(parsed as Record<string, unknown>);
        if (extracted) {
          return extracted;
        }
      }
    } catch {
      // Fall through to plain-text fallback
    }
  }

  // 2. Labeled plain-text fallback (e.g. "意味: ..." / "例文: ...")
  let labeledGloss = '';
  let labeledExample = '';
  const lines = stripped
    .split(/\r?\n+/)
    .map((l) => l.replace(/^[-*•\d.)\s]+/, '').trim())
    .filter(Boolean);

  for (const line of lines) {
    const glossMatch = line.match(/^(?:glossJp|gloss_jp|gloss|意味|説明|定義)\s*[:：]\s*(.+)$/i);
    if (glossMatch && !labeledGloss) {
      labeledGloss = glossMatch[1].trim().replace(/^["「]|["」]$/g, '').trim();
      continue;
    }
    const exampleMatch = line.match(/^(?:exampleJp|example_jp|example|例文|例)\s*[:：]\s*(.+)$/i);
    if (exampleMatch && !labeledExample) {
      labeledExample = exampleMatch[1].trim().replace(/^["「]|["」]$/g, '').trim();
    }
  }

  if (labeledGloss) {
    return labeledExample ? { glossJp: labeledGloss, exampleJp: labeledExample } : { glossJp: labeledGloss };
  }

  // 3. Plain Japanese text fallback (strip accidental wrapping quotes)
  const firstLine = (lines[0] ?? stripped)
    .replace(/^["「]|["」]$/g, '')
    .trim()
    .slice(0, 300);

  if (labeledExample && firstLine) {
    return { glossJp: firstLine, exampleJp: labeledExample };
  }

  return { glossJp: firstLine };
}
