import { ConvexError, v } from 'convex/values';
import type { Doc } from './_generated/dataModel';
import { mutation, query } from './_generated/server';
import { episodePlatformValidator } from './schema';

const MAX_LEMMAS_JSON_CHARS = 120_000;
const MAX_CUE_LEMMA_LISTS_JSON_CHARS = 240_000;
const MAX_QUERY_KEYS = 30;
const MAX_MEDIA_KEY_CHARS = 256;
const MAX_TITLE_CHARS = 300;

/**
 * Auth-gated upsert of a non-expressive episode vocabulary profile
 * (lemma frequency histogram + deduplicated per-cue lemma lists, zero subtitle text).
 */
export const upsertProfile = mutation({
  args: {
    mediaKey: v.string(),
    title: v.string(),
    titleNorm: v.string(),
    platform: episodePlatformValidator,
    totalWords: v.number(),
    cueCount: v.number(),
    lemmasJson: v.string(),
    cueLemmaListsJson: v.string(),
  },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) {
      throw new ConvexError({ code: 'UNAUTHORIZED', message: 'Sign in required.' });
    }

    const mediaKey = args.mediaKey.trim().slice(0, MAX_MEDIA_KEY_CHARS);
    const title = args.title.trim().slice(0, MAX_TITLE_CHARS);
    const titleNorm = args.titleNorm.trim().toLowerCase().slice(0, MAX_TITLE_CHARS);

    if (!mediaKey || !title || !titleNorm) {
      throw new ConvexError({
        code: 'INVALID_INPUT',
        message: 'mediaKey, title, and titleNorm are required.',
      });
    }

    if (args.lemmasJson.length > MAX_LEMMAS_JSON_CHARS) {
      throw new ConvexError({
        code: 'PAYLOAD_TOO_LARGE',
        message: `lemmasJson exceeds maximum length of ${MAX_LEMMAS_JSON_CHARS} characters.`,
      });
    }
    if (args.cueLemmaListsJson.length > MAX_CUE_LEMMA_LISTS_JSON_CHARS) {
      throw new ConvexError({
        code: 'PAYLOAD_TOO_LARGE',
        message: `cueLemmaListsJson exceeds maximum length of ${MAX_CUE_LEMMA_LISTS_JSON_CHARS} characters.`,
      });
    }

    let parsedLemmas: unknown;
    let parsedCueLists: unknown;
    try {
      parsedLemmas = JSON.parse(args.lemmasJson);
      parsedCueLists = JSON.parse(args.cueLemmaListsJson);
    } catch {
      throw new ConvexError({
        code: 'INVALID_INPUT',
        message: 'lemmasJson and cueLemmaListsJson must be valid JSON.',
      });
    }

    if (!parsedLemmas || typeof parsedLemmas !== 'object' || Array.isArray(parsedLemmas)) {
      throw new ConvexError({ code: 'INVALID_INPUT', message: 'lemmasJson must be a JSON object.' });
    }
    if (!Array.isArray(parsedCueLists)) {
      throw new ConvexError({ code: 'INVALID_INPUT', message: 'cueLemmaListsJson must be a JSON array.' });
    }

    const totalWords = Number.isFinite(args.totalWords) ? Math.max(0, Math.floor(args.totalWords)) : 0;
    const cueCount = Number.isFinite(args.cueCount) ? Math.max(0, Math.floor(args.cueCount)) : 0;
    const updatedAt = Date.now();

    const existing = await ctx.db
      .query('episodeProfiles')
      .withIndex('by_media_key', (q) => q.eq('mediaKey', mediaKey))
      .unique();

    if (existing) {
      await ctx.db.patch(existing._id, {
        title,
        titleNorm,
        platform: args.platform,
        totalWords,
        cueCount,
        lemmasJson: args.lemmasJson,
        cueLemmaListsJson: args.cueLemmaListsJson,
        updatedAt,
      });
      return { id: existing._id, updated: true, updatedAt };
    }

    const id = await ctx.db.insert('episodeProfiles', {
      mediaKey,
      title,
      titleNorm,
      platform: args.platform,
      totalWords,
      cueCount,
      lemmasJson: args.lemmasJson,
      cueLemmaListsJson: args.cueLemmaListsJson,
      updatedAt,
    });

    return { id, updated: false, updatedAt };
  },
});

/**
 * Batch lookup of episode vocabulary profiles by `mediaKeys` and/or normalized titles (`titleNorms`).
 * Caps each lookup list at 30 items, performs bounded `.take(1)` index reads, and deduplicates by `mediaKey`.
 */
export const queryProfiles = query({
  args: {
    mediaKeys: v.optional(v.array(v.string())),
    titleNorms: v.optional(v.array(v.string())),
  },
  handler: async (ctx, args) => {
    const cleanMediaKeys = Array.from(
      new Set(
        (args.mediaKeys ?? [])
          .map((k) => k.trim())
          .filter(Boolean)
      )
    ).slice(0, MAX_QUERY_KEYS);

    const cleanTitleNorms = Array.from(
      new Set(
        (args.titleNorms ?? [])
          .map((t) => t.trim().toLowerCase())
          .filter(Boolean)
      )
    ).slice(0, MAX_QUERY_KEYS);

    const byMediaKey = new Map<string, Doc<'episodeProfiles'>>();

    const mediaKeyMatches = await Promise.all(
      cleanMediaKeys.map((key) =>
        ctx.db
          .query('episodeProfiles')
          .withIndex('by_media_key', (q) => q.eq('mediaKey', key))
          .take(1)
      )
    );
    for (const rows of mediaKeyMatches) {
      const doc = rows[0];
      if (doc) {
        byMediaKey.set(doc.mediaKey, doc);
      }
    }

    const titleNormMatches = await Promise.all(
      cleanTitleNorms.map((norm) =>
        ctx.db
          .query('episodeProfiles')
          .withIndex('by_title_norm', (q) => q.eq('titleNorm', norm))
          .take(1)
      )
    );
    for (const rows of titleNormMatches) {
      const doc = rows[0];
      if (doc && !byMediaKey.has(doc.mediaKey)) {
        byMediaKey.set(doc.mediaKey, doc);
      }
    }

    return Array.from(byMediaKey.values()).map((doc) => ({
      mediaKey: doc.mediaKey,
      title: doc.title,
      titleNorm: doc.titleNorm,
      platform: doc.platform,
      totalWords: doc.totalWords,
      cueCount: doc.cueCount,
      lemmasJson: doc.lemmasJson,
      cueLemmaListsJson: doc.cueLemmaListsJson,
      updatedAt: doc.updatedAt,
    }));
  },
});
