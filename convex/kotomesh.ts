import { ConvexError, v } from 'convex/values';
import { mutation, query } from './_generated/server';
import { targetLanguageValidator } from './schema';

const MAX_COMPACT_CUES = 2500;
const MAX_CUES_JSON_CHARS = 450_000;
const MAX_MEDIA_KEY_CHARS = 256;
const MAX_TITLE_CHARS = 300;
const MAX_MODEL_CHARS = 120;
const MAX_OFFSET_SEC = 30;
const MAX_TIMESTAMP_SEC = 360_000;
const MIN_CUES_TO_PUBLISH = 3;

export interface CompactCueInput {
  videoTimeSec?: number;
  endTimeSec?: number;
  text: string;
}

export interface CompactCue {
  startSec: number;
  endSec: number;
  text: string;
}

function round2(value: number): number {
  const rounded = Math.round(value * 100) / 100;
  return Object.is(rounded, -0) ? 0 : rounded;
}

/**
 * Encodes subtitle cues into a compact JSON array of `[startSec, endSec, text]` tuples.
 * Skips empty text lines, rounds timestamps to 2 decimals, and caps at 2500 cues.
 */
export function serializeCompactCues(
  cues: Array<CompactCueInput>
): { cuesJson: string; cueCount: number } {
  const tuples: Array<[number, number, string]> = [];

  for (const cue of cues) {
    if (!cue || typeof cue.text !== 'string') continue;
    const text = cue.text.trim();
    if (!text) continue;

    const rawStart =
      typeof cue.videoTimeSec === 'number' && Number.isFinite(cue.videoTimeSec)
        ? Math.max(0, Math.min(MAX_TIMESTAMP_SEC, cue.videoTimeSec))
        : 0;
    const rawEnd =
      typeof cue.endTimeSec === 'number' && Number.isFinite(cue.endTimeSec)
        ? Math.max(rawStart, Math.min(MAX_TIMESTAMP_SEC, cue.endTimeSec))
        : rawStart;

    tuples.push([round2(rawStart), round2(rawEnd), text]);
    if (tuples.length >= MAX_COMPACT_CUES) {
      break;
    }
  }

  return {
    cuesJson: JSON.stringify(tuples),
    cueCount: tuples.length,
  };
}

/**
 * Safely parses a compact `[startSec, endSec, text]` JSON payload, validating numeric bounds and strings.
 */
export function deserializeCompactCues(cuesJson: string): Array<CompactCue> {
  if (!cuesJson || typeof cuesJson !== 'string') {
    return [];
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(cuesJson);
  } catch {
    return [];
  }

  if (!Array.isArray(parsed)) {
    return [];
  }

  const out: Array<CompactCue> = [];
  for (const item of parsed) {
    if (!Array.isArray(item) || item.length < 3) continue;
    const [rawStart, rawEnd, rawText] = item as [unknown, unknown, unknown];

    if (typeof rawStart !== 'number' || !Number.isFinite(rawStart) || rawStart < 0 || rawStart > MAX_TIMESTAMP_SEC) {
      continue;
    }
    if (typeof rawEnd !== 'number' || !Number.isFinite(rawEnd) || rawEnd < 0 || rawEnd > MAX_TIMESTAMP_SEC) {
      continue;
    }
    if (typeof rawText !== 'string') {
      continue;
    }

    const text = rawText.trim();
    if (!text) continue;

    const startSec = round2(rawStart);
    const endSec = round2(Math.max(rawStart, rawEnd));
    out.push({ startSec, endSec, text });

    if (out.length >= MAX_COMPACT_CUES) {
      break;
    }
  }

  return out;
}

/**
 * Computes a running consensus timing offset in seconds.
 * Clamps `nextOffset` to `[-30, 30]`, dampens outlier weight to `0.25` when `prevCount >= 3`
 * and `|nextOffset - prevAvg| > 4.0`, and rounds to 2 decimals.
 */
export function computeRunningOffsetConsensus(
  prevAvg: number,
  prevCount: number,
  nextOffset: number
): { avgOffsetSec: number; offsetVoteCount: number } {
  const safePrevCount = Number.isFinite(prevCount) && prevCount > 0 ? Math.floor(prevCount) : 0;
  const safePrevAvg = Number.isFinite(prevAvg)
    ? Math.max(-MAX_OFFSET_SEC, Math.min(MAX_OFFSET_SEC, prevAvg))
    : 0;

  if (!Number.isFinite(nextOffset)) {
    return {
      avgOffsetSec: round2(safePrevAvg),
      offsetVoteCount: safePrevCount,
    };
  }

  const clampedNext = Math.max(-MAX_OFFSET_SEC, Math.min(MAX_OFFSET_SEC, nextOffset));
  if (safePrevCount === 0) {
    return {
      avgOffsetSec: round2(clampedNext),
      offsetVoteCount: 1,
    };
  }

  const isOutlier = safePrevCount >= 3 && Math.abs(clampedNext - safePrevAvg) > 4.0;
  const weight = isOutlier ? 0.25 : 1;
  const nextAvg = (safePrevAvg * safePrevCount + clampedNext * weight) / (safePrevCount + weight);

  return {
    avgOffsetSec: round2(nextAvg),
    offsetVoteCount: safePrevCount + 1,
  };
}

/**
 * Looks up a shared AI-generated KotoMesh transcript by `(mediaKey, language)`.
 */
export const lookupTranscript = query({
  args: {
    mediaKey: v.string(),
    language: v.optional(targetLanguageValidator),
  },
  handler: async (ctx, args) => {
    const mediaKey = args.mediaKey.trim().slice(0, MAX_MEDIA_KEY_CHARS);
    if (!mediaKey) return null;
    const language = args.language ?? 'ja';

    const doc = await ctx.db
      .query('communityTranscripts')
      .withIndex('by_media_key_lang', (q) => q.eq('mediaKey', mediaKey).eq('language', language))
      .unique();

    if (!doc) return null;

    return {
      mediaKey: doc.mediaKey,
      language: doc.language,
      title: doc.title,
      model: doc.model,
      durationSec: doc.durationSec,
      cueCount: doc.cueCount,
      cuesJson: doc.cuesJson,
      avgOffsetSec: doc.avgOffsetSec,
      offsetVoteCount: doc.offsetVoteCount,
      contributorCount: doc.contributorCount,
      hitCount: doc.hitCount,
      updatedAt: doc.updatedAt,
    };
  },
});

/**
 * Increments the community hit counter when a user loads a KotoMesh transcript.
 */
export const recordHit = mutation({
  args: {
    mediaKey: v.string(),
    language: v.optional(targetLanguageValidator),
  },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) {
      throw new ConvexError({ code: 'UNAUTHORIZED', message: 'Sign in required.' });
    }

    const mediaKey = args.mediaKey.trim().slice(0, MAX_MEDIA_KEY_CHARS);
    if (!mediaKey) {
      return { updated: false, hitCount: 0 };
    }
    const language = args.language ?? 'ja';

    const existing = await ctx.db
      .query('communityTranscripts')
      .withIndex('by_media_key_lang', (q) => q.eq('mediaKey', mediaKey).eq('language', language))
      .unique();

    if (!existing) {
      return { updated: false, hitCount: 0 };
    }

    const hitCount = existing.hitCount + 1;
    await ctx.db.patch(existing._id, { hitCount });
    return { updated: true, hitCount };
  },
});

/**
 * Publishes an AI-generated STT transcript to KotoMesh.
 * Strictly stores `source: 'ai_stt'` (never platform/DRM TTML).
 */
export const publishTranscript = mutation({
  args: {
    mediaKey: v.string(),
    language: v.optional(targetLanguageValidator),
    title: v.string(),
    model: v.string(),
    durationSec: v.number(),
    cuesJson: v.string(),
    cueCount: v.number(),
  },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) {
      throw new ConvexError({ code: 'UNAUTHORIZED', message: 'Sign in required.' });
    }

    const mediaKey = args.mediaKey.trim().slice(0, MAX_MEDIA_KEY_CHARS);
    const title = args.title.trim().slice(0, MAX_TITLE_CHARS);
    const model = args.model.trim().slice(0, MAX_MODEL_CHARS);
    const language = args.language ?? 'ja';

    if (!mediaKey || !title || !model) {
      throw new ConvexError({
        code: 'INVALID_INPUT',
        message: 'mediaKey, title, and model are required.',
      });
    }

    if (args.cuesJson.length > MAX_CUES_JSON_CHARS) {
      throw new ConvexError({
        code: 'PAYLOAD_TOO_LARGE',
        message: `cuesJson exceeds maximum length of ${MAX_CUES_JSON_CHARS} characters.`,
      });
    }

    if (!Number.isFinite(args.cueCount) || args.cueCount < MIN_CUES_TO_PUBLISH) {
      throw new ConvexError({
        code: 'INVALID_INPUT',
        message: `At least ${MIN_CUES_TO_PUBLISH} cues are required to publish a transcript.`,
      });
    }

    const parsedCues = deserializeCompactCues(args.cuesJson);
    if (parsedCues.length < MIN_CUES_TO_PUBLISH) {
      throw new ConvexError({
        code: 'INVALID_INPUT',
        message: `cuesJson must contain at least ${MIN_CUES_TO_PUBLISH} valid cues.`,
      });
    }

    const cueCount = Math.floor(args.cueCount);
    const durationSec =
      Number.isFinite(args.durationSec) && args.durationSec >= 0
        ? round2(Math.min(MAX_TIMESTAMP_SEC, args.durationSec))
        : 0;
    const now = Date.now();

    const existing = await ctx.db
      .query('communityTranscripts')
      .withIndex('by_media_key_lang', (q) => q.eq('mediaKey', mediaKey).eq('language', language))
      .unique();

    if (existing) {
      const shouldReplaceCues = cueCount >= existing.cueCount * 0.9;
      const contributorCount = existing.contributorCount + 1;

      if (shouldReplaceCues) {
        await ctx.db.patch(existing._id, {
          title,
          model,
          durationSec,
          cueCount,
          cuesJson: args.cuesJson,
          contributorCount,
          updatedAt: now,
        });
      } else {
        await ctx.db.patch(existing._id, {
          contributorCount,
          updatedAt: now,
        });
      }

      return {
        id: existing._id,
        updated: true,
        replacedCues: shouldReplaceCues,
        contributorCount,
        updatedAt: now,
      };
    }

    const id = await ctx.db.insert('communityTranscripts', {
      mediaKey,
      language,
      title,
      model,
      source: 'ai_stt',
      durationSec,
      cueCount,
      cuesJson: args.cuesJson,
      avgOffsetSec: 0,
      offsetVoteCount: 0,
      contributorCount: 1,
      hitCount: 0,
      createdAt: now,
      updatedAt: now,
    });

    return {
      id,
      updated: false,
      replacedCues: true,
      contributorCount: 1,
      updatedAt: now,
    };
  },
});

/**
 * Reports a user's acoustic/manual timing sync offset vote into the community consensus average.
 */
export const reportSyncOffset = mutation({
  args: {
    mediaKey: v.string(),
    language: v.optional(targetLanguageValidator),
    offsetSec: v.number(),
  },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) {
      throw new ConvexError({ code: 'UNAUTHORIZED', message: 'Sign in required.' });
    }

    if (!Number.isFinite(args.offsetSec) || Math.abs(args.offsetSec) > MAX_OFFSET_SEC) {
      throw new ConvexError({
        code: 'INVALID_INPUT',
        message: `offsetSec must be between -${MAX_OFFSET_SEC} and ${MAX_OFFSET_SEC} seconds.`,
      });
    }

    const mediaKey = args.mediaKey.trim().slice(0, MAX_MEDIA_KEY_CHARS);
    if (!mediaKey) {
      return { updated: false, avgOffsetSec: 0, offsetVoteCount: 0 };
    }
    const language = args.language ?? 'ja';

    const existing = await ctx.db
      .query('communityTranscripts')
      .withIndex('by_media_key_lang', (q) => q.eq('mediaKey', mediaKey).eq('language', language))
      .unique();

    if (!existing) {
      return { updated: false, avgOffsetSec: 0, offsetVoteCount: 0 };
    }

    const consensus = computeRunningOffsetConsensus(
      existing.avgOffsetSec,
      existing.offsetVoteCount,
      args.offsetSec
    );

    await ctx.db.patch(existing._id, {
      avgOffsetSec: consensus.avgOffsetSec,
      offsetVoteCount: consensus.offsetVoteCount,
      updatedAt: Date.now(),
    });

    return {
      updated: true,
      avgOffsetSec: consensus.avgOffsetSec,
      offsetVoteCount: consensus.offsetVoteCount,
    };
  },
});
