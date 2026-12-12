import { paginationOptsValidator } from 'convex/server';
import { ConvexError, v } from 'convex/values';
import { mutation, query, type MutationCtx, type QueryCtx } from './_generated/server';
import { applyUserStatsDelta, getUserStats } from './lib/userStats';

const cardTypeValidator = v.union(v.literal('word'), v.literal('sentence'), v.literal('audio_sentence'));
const screenshotFormatValidator = v.union(v.literal('webp'), v.literal('jpeg'), v.literal('png'));

async function requireUser(ctx: QueryCtx | MutationCtx) {
  const identity = await ctx.auth.getUserIdentity();
  if (!identity) {
    throw new ConvexError({ code: 'UNAUTHORIZED', message: 'Sign in required.' });
  }

  const user = await ctx.db
    .query('users')
    .withIndex('by_token', (q) => q.eq('tokenIdentifier', identity.tokenIdentifier))
    .unique();

  if (!user) {
    throw new ConvexError({ code: 'ACCOUNT_NOT_INITIALIZED', message: 'Call account:ensureAccount first.' });
  }

  return user;
}

/**
 * O(1) mined card count for the signed-in user from the userStats counter document.
 */
export const count = query({
  args: {},
  handler: async (ctx) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) return 0;

    const user = await ctx.db
      .query('users')
      .withIndex('by_token', (q) => q.eq('tokenIdentifier', identity.tokenIdentifier))
      .unique();
    if (!user) return 0;

    const stats = await getUserStats(ctx, user._id);
    return stats.minedCards;
  },
});

/**
 * Generates a short-lived Convex File Storage upload URL for card screenshots/audio.
 */
export const generateUploadUrl = mutation({
  args: {},
  handler: async (ctx) => {
    await requireUser(ctx);
    return ctx.storage.generateUploadUrl();
  },
});

/**
 * Paginated list of mined cards (newest first) with signed media URLs for the signed-in user.
 */
export const listPage = query({
  args: { paginationOpts: paginationOptsValidator },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) {
      return { page: [], isDone: true, continueCursor: '' };
    }

    const user = await ctx.db
      .query('users')
      .withIndex('by_token', (q) => q.eq('tokenIdentifier', identity.tokenIdentifier))
      .unique();
    if (!user) {
      return { page: [], isDone: true, continueCursor: '' };
    }

    const result = await ctx.db
      .query('minedCards')
      .withIndex('by_user_created', (q) => q.eq('userId', user._id))
      .order('desc')
      .paginate(args.paginationOpts);

    const page = await Promise.all(
      result.page.map(async (doc) => ({
        ...doc,
        screenshotUrl: doc.screenshotStorageId
          ? (await ctx.storage.getUrl(doc.screenshotStorageId)) ?? undefined
          : undefined,
        audioUrl: doc.audioStorageId
          ? (await ctx.storage.getUrl(doc.audioStorageId)) ?? undefined
          : undefined,
      }))
    );

    return {
      ...result,
      page,
    };
  },
});

/**
 * Déjà Vu Flashbacks: fetches recent previously mined cards for a given word
 * (excluding the current page URL when provided) with signed screenshot & audio URLs.
 */
export const getFlashbacksByWord = query({
  args: {
    word: v.string(),
    excludeSourceUrl: v.optional(v.string()),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) return [];

    const user = await ctx.db
      .query('users')
      .withIndex('by_token', (q) => q.eq('tokenIdentifier', identity.tokenIdentifier))
      .unique();
    if (!user) return [];

    const word = args.word.trim();
    if (!word) return [];

    const cap = Math.max(0, Math.min(Math.floor(args.limit ?? 3), 5));
    if (cap === 0) return [];

    const rows = await ctx.db
      .query('minedCards')
      .withIndex('by_user_word', (q) => q.eq('userId', user._id).eq('word', word))
      .order('desc')
      .take(12);

    const excludeUrl = args.excludeSourceUrl?.trim();
    const filtered = excludeUrl
      ? rows.filter((doc) => doc.sourceUrl.trim() !== excludeUrl)
      : rows;

    const selected = filtered.slice(0, cap);

    return Promise.all(
      selected.map(async (doc) => {
        const screenshotUrl = doc.screenshotStorageId
          ? (await ctx.storage.getUrl(doc.screenshotStorageId)) ?? undefined
          : undefined;
        const audioUrl = doc.audioStorageId
          ? (await ctx.storage.getUrl(doc.audioStorageId)) ?? undefined
          : undefined;

        return {
          id: String(doc._id),
          word: doc.word,
          reading: doc.reading,
          sentence: doc.sentence,
          ...(doc.translation ? { translation: doc.translation } : {}),
          sourceTitle: doc.sourceTitle,
          sourceUrl: doc.sourceUrl,
          ...(screenshotUrl ? { screenshotUrl } : {}),
          ...(audioUrl ? { audioUrl } : {}),
          ...(doc.audioMimeType ? { audioMimeType: doc.audioMimeType } : {}),
          createdAt: doc.createdAt,
        };
      })
    );
  },
});

/**
 * Records a mined card entry with optional Convex File Storage media references.
 */
export const create = mutation({
  args: {
    word: v.string(),
    surfaceWord: v.optional(v.string()),
    reading: v.string(),
    meaning: v.string(),
    sentence: v.string(),
    translation: v.optional(v.string()),
    notes: v.optional(v.string()),
    cardType: v.optional(cardTypeValidator),
    sourceTitle: v.string(),
    sourceUrl: v.string(),
    screenshotStorageId: v.optional(v.id('_storage')),
    screenshotFormat: v.optional(screenshotFormatValidator),
    audioStorageId: v.optional(v.id('_storage')),
    audioMimeType: v.optional(v.string()),
    ankiNoteId: v.optional(v.number()),
    ankiSentAt: v.optional(v.number()),
    createdAt: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const user = await requireUser(ctx);
    const word = args.word.trim();
    if (!word) {
      throw new ConvexError({ code: 'INVALID_INPUT', message: 'Word cannot be empty.' });
    }

    const createdAt = args.createdAt ?? Date.now();
    const id = await ctx.db.insert('minedCards', {
      userId: user._id,
      word,
      surfaceWord: args.surfaceWord?.trim() || undefined,
      reading: args.reading.trim(),
      meaning: args.meaning.trim(),
      sentence: args.sentence.trim(),
      translation: args.translation?.trim() || undefined,
      notes: args.notes?.trim() || undefined,
      cardType: args.cardType,
      sourceTitle: args.sourceTitle.trim(),
      sourceUrl: args.sourceUrl.trim(),
      screenshotStorageId: args.screenshotStorageId,
      screenshotFormat: args.screenshotFormat,
      audioStorageId: args.audioStorageId,
      audioMimeType: args.audioMimeType,
      ankiNoteId: args.ankiNoteId,
      ankiSentAt: args.ankiSentAt,
      createdAt,
    });

    await applyUserStatsDelta(ctx, user._id, { minedCards: 1 });

    const screenshotUrl = args.screenshotStorageId
      ? (await ctx.storage.getUrl(args.screenshotStorageId)) ?? undefined
      : undefined;
    const audioUrl = args.audioStorageId
      ? (await ctx.storage.getUrl(args.audioStorageId)) ?? undefined
      : undefined;

    return { id, createdAt, screenshotUrl, audioUrl };
  },
});

/**
 * Marks a mined card record as exported to Anki.
 */
export const markSentToAnki = mutation({
  args: {
    id: v.id('minedCards'),
    ankiNoteId: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const user = await requireUser(ctx);
    const existing = await ctx.db.get(args.id);
    if (!existing || existing.userId !== user._id) {
      return null;
    }

    const ankiSentAt = Date.now();
    await ctx.db.patch(args.id, {
      ...(args.ankiNoteId !== undefined ? { ankiNoteId: args.ankiNoteId } : {}),
      ankiSentAt,
    });
    return { id: args.id, ankiNoteId: args.ankiNoteId ?? existing.ankiNoteId, ankiSentAt };
  },
});

/**
 * Deletes a mined card record owned by the signed-in user along with any stored media files.
 */
export const remove = mutation({
  args: {
    id: v.id('minedCards'),
  },
  handler: async (ctx, args) => {
    const user = await requireUser(ctx);
    const existing = await ctx.db.get(args.id);
    if (!existing || existing.userId !== user._id) {
      return { deleted: false };
    }
    if (existing.screenshotStorageId) {
      await ctx.storage.delete(existing.screenshotStorageId);
    }
    if (existing.audioStorageId) {
      await ctx.storage.delete(existing.audioStorageId);
    }
    await applyUserStatsDelta(ctx, user._id, { minedCards: -1 });
    await ctx.db.delete(args.id);
    return { deleted: true };
  },
});
