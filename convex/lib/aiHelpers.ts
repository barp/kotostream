export interface TranslationContextInput {
  targetWord?: string;
  contextBefore?: string[];
  contextAfter?: string[];
  showTitle?: string;
}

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
