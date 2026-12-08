import { ConvexError, v } from 'convex/values';
import { internal } from './_generated/api';
import { action } from './_generated/server';
import {
  isDedicatedSttModel,
  isLikelyHallucination,
  normalizeAudioFormat,
  parseDiarizedLlmResponse,
  type SpeakerSegment,
} from './lib/aiHelpers';
import { resolveSttModel } from './lib/plans';

/** Cap base64 payload (~10 MB raw audio) to stay safely inside Convex argument limits */
const MAX_AUDIO_BASE64_CHARS = 14_000_000;

function requireOpenRouterKey(): string {
  const apiKey = process.env.OPENROUTER_API_KEY?.trim();
  if (!apiKey) {
    throw new ConvexError({
      code: 'SERVER_MISCONFIGURED',
      message: 'OPENROUTER_API_KEY is not configured on the Convex deployment.',
    });
  }
  return apiKey;
}

async function callOpenRouterDedicatedStt(params: {
  apiKey: string;
  audioBase64: string;
  format: string;
  model: string;
  contextPrompt?: string;
  previousTranscript?: string;
}): Promise<{ text: string; segments?: SpeakerSegment[] }> {
  const promptParts = [params.contextPrompt?.trim(), params.previousTranscript?.slice(-80)].filter(Boolean);
  const body: Record<string, unknown> = {
    model: params.model,
    input_audio: {
      data: params.audioBase64,
      format: params.format,
    },
    language: 'ja',
  };
  if (promptParts.length > 0) {
    body.prompt = promptParts.join(' ');
  }

  const lowerModel = params.model.toLowerCase();
  if (lowerModel.includes('whisper-large-v3')) {
    body.provider = { order: ['groq'], allow_fallbacks: true };
  } else if (lowerModel.includes('mai-transcribe')) {
    body.response_format = 'verbose_json';
    body.timestamp_granularities = ['segment'];
    body.provider = { options: { azure: { diarization: { enabled: true } } } };
  }

  const res = await fetch('https://openrouter.ai/api/v1/audio/transcriptions', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${params.apiKey}`,
      'Content-Type': 'application/json',
      'X-Title': 'KotoStream Cloud',
    },
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    const errBody = await res.text().catch(() => '');
    throw new Error(`OpenRouter STT error (${res.status}): ${errBody.slice(0, 200) || res.statusText}`);
  }

  const json = (await res.json()) as {
    text?: string;
    segments?: Array<{ text?: string; speaker?: string | number }>;
    words?: Array<{ text?: string; word?: string; speaker_id?: string | number; speaker?: string | number }>;
  };

  if (json.segments && json.segments.some((s) => s.speaker !== undefined)) {
    const speakerIndex = new Map<string, number>();
    const grouped: SpeakerSegment[] = [];
    for (const seg of json.segments) {
      const segText = (seg.text ?? '').trim();
      if (!segText) continue;
      const rawSpk = String(seg.speaker ?? '0');
      if (!speakerIndex.has(rawSpk)) speakerIndex.set(rawSpk, speakerIndex.size + 1);
      const spkNum = speakerIndex.get(rawSpk)!;
      const last = grouped[grouped.length - 1];
      if (last && last.speaker === spkNum) {
        last.text += segText;
      } else {
        grouped.push({ speaker: spkNum, text: segText });
      }
    }
    if (grouped.length > 0) {
      const sliced = grouped.slice(-2);
      return { text: sliced.map((s) => s.text).join('\n'), segments: sliced };
    }
  }

  if (json.words && json.words.some((w) => w.speaker_id !== undefined || w.speaker !== undefined)) {
    const speakerIndex = new Map<string, number>();
    const grouped: SpeakerSegment[] = [];
    for (const w of json.words) {
      const tok = w.text ?? w.word ?? '';
      if (!tok) continue;
      const rawSpk = String(w.speaker_id ?? w.speaker ?? '0');
      if (!speakerIndex.has(rawSpk)) speakerIndex.set(rawSpk, speakerIndex.size + 1);
      const spkNum = speakerIndex.get(rawSpk)!;
      const last = grouped[grouped.length - 1];
      if (last && last.speaker === spkNum) {
        last.text += tok;
      } else {
        grouped.push({ speaker: spkNum, text: tok });
      }
    }
    const cleaned = grouped.map((g) => ({ speaker: g.speaker, text: g.text.trim() })).filter((g) => g.text);
    if (cleaned.length > 0) {
      const sliced = cleaned.slice(-2);
      return { text: sliced.map((s) => s.text).join('\n'), segments: sliced };
    }
  }

  return { text: json.text ?? '' };
}

async function callOpenRouterAudioLlm(params: {
  apiKey: string;
  audioBase64: string;
  format: string;
  model: string;
  contextPrompt?: string;
  previousTranscript?: string;
}): Promise<{ text: string; segments?: SpeakerSegment[] }> {
  const contextHint = [
    params.contextPrompt?.trim() ? `Show context: ${params.contextPrompt.trim()}.` : '',
    params.previousTranscript ? `Previous line: ${params.previousTranscript.slice(-60)}` : '',
  ]
    .filter(Boolean)
    .join(' ');

  const instruction =
    `Transcribe ONLY the spoken Japanese dialogue in this audio verbatim. ` +
    `Return ONLY a compact JSON array of objects like [{"speaker":1,"text":"..."}]. ` +
    `Rules: If ONE person speaks, return 1 object with speaker 1. ` +
    `If TWO different voices speak or overlap, separate them by voice into speaker 1 and speaker 2 (1 sentence per speaker). ` +
    `No romaji, no English translation, no commentary. If there is only silence, music, or sound effects, return []. ` +
    contextHint;

  const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${params.apiKey}`,
      'Content-Type': 'application/json',
      'X-Title': 'KotoStream Cloud',
    },
    body: JSON.stringify({
      model: params.model,
      temperature: 0,
      max_tokens: 180,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: instruction },
            {
              type: 'input_audio',
              input_audio: {
                data: params.audioBase64,
                format: params.format,
              },
            },
          ],
        },
      ],
    }),
  });

  if (!res.ok) {
    const errBody = await res.text().catch(() => '');
    throw new Error(`OpenRouter Audio error (${res.status}): ${errBody.slice(0, 200) || res.statusText}`);
  }

  const json = (await res.json()) as {
    choices?: Array<{ message?: { content?: string | Array<{ type?: string; text?: string }> } }>;
  };
  const content = json.choices?.[0]?.message?.content;
  const rawText = Array.isArray(content)
    ? content.map((c) => c.text ?? '').join('')
    : typeof content === 'string'
      ? content
      : '';

  return parseDiarizedLlmResponse(rawText);
}

export interface TranscribeChunkResult {
  text: string;
  latencyMs: number;
  filtered: boolean;
  segments?: SpeakerSegment[];
  remainingSec: number;
}

export interface TranscribeBatchCue {
  id: string;
  text: string;
  timestampMs: number;
  videoTimeSec: number;
  endTimeSec: number;
  source: 'file';
}

export interface TranscribeBatchChunkResult {
  cues: TranscribeBatchCue[];
  remainingSec: number;
}

/**
 * Live audio chunk transcription via KotoStream Cloud (OpenRouter).
 */
export const transcribeChunk = action({
  args: {
    audioBase64: v.string(),
    mimeType: v.string(),
    durationSec: v.number(),
    model: v.optional(v.string()),
    contextPrompt: v.optional(v.string()),
    previousTranscript: v.optional(v.string()),
    rms: v.optional(v.number()),
  },
  handler: async (ctx, args): Promise<TranscribeChunkResult> => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) {
      throw new ConvexError({ code: 'UNAUTHORIZED', message: 'Sign in to use KotoStream Cloud STT.' });
    }
    if (!args.audioBase64 || args.audioBase64.length > MAX_AUDIO_BASE64_CHARS) {
      throw new ConvexError({ code: 'INVALID_INPUT', message: 'Audio chunk is empty or too large.' });
    }

    const quota = await ctx.runMutation(internal.internal.reserveSttQuota, {
      tokenIdentifier: identity.tokenIdentifier,
      email: identity.email,
      name: identity.name,
      durationSec: args.durationSec,
    });

    const startedAt = Date.now();
    try {
      const apiKey = requireOpenRouterKey();
      const model = resolveSttModel(args.model, quota.effectivePlan);
      const format = normalizeAudioFormat(args.mimeType);

      const result = isDedicatedSttModel(model)
        ? await callOpenRouterDedicatedStt({
            apiKey,
            audioBase64: args.audioBase64,
            format,
            model,
            contextPrompt: args.contextPrompt,
            previousTranscript: args.previousTranscript,
          })
        : await callOpenRouterAudioLlm({
            apiKey,
            audioBase64: args.audioBase64,
            format,
            model,
            contextPrompt: args.contextPrompt,
            previousTranscript: args.previousTranscript,
          });

      const cleaned = result.text.trim();
      const latencyMs = Date.now() - startedAt;

      if (!cleaned || isLikelyHallucination(cleaned, args.rms)) {
        return {
          text: '',
          latencyMs,
          filtered: true,
          remainingSec: quota.remainingSec,
        };
      }

      return {
        text: cleaned,
        latencyMs,
        filtered: false,
        segments: result.segments,
        remainingSec: quota.remainingSec,
      };
    } catch (err) {
      await ctx.runMutation(internal.internal.refundSttQuota, {
        userId: quota.userId,
        periodKey: quota.periodKey,
        refundSec: quota.reservedSec,
      });
      if (err instanceof ConvexError) throw err;
      throw new ConvexError({
        code: 'UPSTREAM_ERROR',
        message: err instanceof Error ? err.message : 'STT transcription failed.',
      });
    }
  },
});

/**
 * Batch transcription with segment timestamps for 4x episode pre-scanning.
 */
export const transcribeBatchChunk = action({
  args: {
    audioBase64: v.string(),
    mimeType: v.string(),
    chunkOffsetSec: v.number(),
    durationSec: v.number(),
    model: v.optional(v.string()),
    showTitle: v.optional(v.string()),
    contextPrompt: v.optional(v.string()),
  },
  handler: async (ctx, args): Promise<TranscribeBatchChunkResult> => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) {
      throw new ConvexError({ code: 'UNAUTHORIZED', message: 'Sign in to use KotoStream Cloud pre-scan.' });
    }
    if (!args.audioBase64 || args.audioBase64.length > MAX_AUDIO_BASE64_CHARS) {
      throw new ConvexError({ code: 'INVALID_INPUT', message: 'Audio chunk is empty or too large.' });
    }

    const quota = await ctx.runMutation(internal.internal.reserveSttQuota, {
      tokenIdentifier: identity.tokenIdentifier,
      email: identity.email,
      name: identity.name,
      durationSec: args.durationSec,
    });

    try {
      const apiKey = requireOpenRouterKey();
      const resolved = resolveSttModel(args.model, quota.effectivePlan);
      const model = isDedicatedSttModel(resolved) ? resolved : 'openai/whisper-large-v3-turbo';
      const format = normalizeAudioFormat(args.mimeType);

      const promptParts = [args.showTitle?.trim(), args.contextPrompt?.trim()].filter(Boolean);
      const body: Record<string, unknown> = {
        model,
        input_audio: { data: args.audioBase64, format },
        language: 'ja',
        response_format: 'verbose_json',
        timestamp_granularities: ['segment'],
      };
      if (promptParts.length > 0) {
        body.prompt = promptParts.join(' — ');
      }

      const lowerModel = model.toLowerCase();
      if (lowerModel.includes('whisper-large-v3')) {
        body.provider = { order: ['groq'], allow_fallbacks: true };
      } else if (lowerModel.includes('mai-transcribe')) {
        body.provider = { options: { azure: { diarization: { enabled: true } } } };
      }

      const res = await fetch('https://openrouter.ai/api/v1/audio/transcriptions', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
          'X-Title': 'KotoStream Cloud',
        },
        body: JSON.stringify(body),
      });

      if (!res.ok) {
        const errBody = await res.text().catch(() => '');
        throw new Error(`OpenRouter batch STT error (${res.status}): ${errBody.slice(0, 200) || res.statusText}`);
      }

      const json = (await res.json()) as {
        text?: string;
        segments?: Array<{ start?: number; end?: number; text?: string }>;
      };

      const cues: Array<{
        id: string;
        text: string;
        timestampMs: number;
        videoTimeSec: number;
        endTimeSec: number;
        source: 'file';
      }> = [];

      if (json.segments && json.segments.length > 0) {
        for (let i = 0; i < json.segments.length; i++) {
          const seg = json.segments[i];
          const text = (seg.text ?? '').trim();
          if (!text || isLikelyHallucination(text)) continue;
          const startSec = args.chunkOffsetSec + (seg.start ?? 0);
          const endSec = args.chunkOffsetSec + (seg.end ?? (seg.start ?? 0) + 3);
          cues.push({
            id: `gen_${Math.round(startSec * 1000)}_${i}`,
            text,
            timestampMs: Math.round(startSec * 1000),
            videoTimeSec: startSec,
            endTimeSec: Math.max(startSec + 0.5, endSec),
            source: 'file',
          });
        }
      } else if (json.text?.trim() && !isLikelyHallucination(json.text)) {
        cues.push({
          id: `gen_${Math.round(args.chunkOffsetSec * 1000)}`,
          text: json.text.trim(),
          timestampMs: Math.round(args.chunkOffsetSec * 1000),
          videoTimeSec: args.chunkOffsetSec,
          endTimeSec: args.chunkOffsetSec + 6,
          source: 'file',
        });
      }

      return {
        cues,
        remainingSec: quota.remainingSec,
      };
    } catch (err) {
      await ctx.runMutation(internal.internal.refundSttQuota, {
        userId: quota.userId,
        periodKey: quota.periodKey,
        refundSec: quota.reservedSec,
      });
      if (err instanceof ConvexError) throw err;
      throw new ConvexError({
        code: 'UPSTREAM_ERROR',
        message: err instanceof Error ? err.message : 'Batch STT transcription failed.',
      });
    }
  },
});
