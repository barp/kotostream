import { paginationOptsValidator } from 'convex/server';
import { ConvexError, v } from 'convex/values';
import { mutation, query, type MutationCtx, type QueryCtx } from './_generated/server';

const cardTypeValidator = v.union(v.literal('word'), v.literal('sentence'), v.literal('audio_sentence'));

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
 * Paginated list of mined cards (newest first) for the signed-in user.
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

    return ctx.db
      .query('minedCards')
      .withIndex('by_user_created', (q) => q.eq('userId', user._id))
      .order('desc')
      .paginate(args.paginationOpts);
  },
});

/**
 * Records a lightweight mined card entry (no media blobs — history only).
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
      ankiNoteId: args.ankiNoteId,
      ankiSentAt: args.ankiSentAt,
      createdAt,
    });

    return { id, createdAt };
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
 * Batch-imports legacy local mined cards (up to 200 per call), deduplicating by word + createdAt.
 */
export const bulkImport = mutation({
  args: {
    cards: v.array(
      v.object({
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
        ankiNoteId: v.optional(v.number()),
        ankiSentAt: v.optional(v.number()),
        createdAt: v.number(),
      })
    ),
  },
  handler: async (ctx, { cards }) => {
    const user = await requireUser(ctx);
    if (cards.length > 200) {
      throw new ConvexError({ code: 'INVALID_INPUT', message: 'Send at most 200 cards per bulkImport batch.' });
    }

    let inserted = 0;
    let skipped = 0;

    for (const card of cards) {
      const word = card.word.trim();
      if (!word) {
        skipped++;
        continue;
      }

      const sameTs = await ctx.db
        .query('minedCards')
        .withIndex('by_user_created', (q) => q.eq('userId', user._id).eq('createdAt', card.createdAt))
        .take(5);

      if (sameTs.some((existing) => existing.word === word)) {
        skipped++;
        continue;
      }

      await ctx.db.insert('minedCards', {
        userId: user._id,
        word,
        surfaceWord: card.surfaceWord?.trim() || undefined,
        reading: card.reading.trim(),
        meaning: card.meaning.trim(),
        sentence: card.sentence.trim(),
        translation: card.translation?.trim() || undefined,
        notes: card.notes?.trim() || undefined,
        cardType: card.cardType,
        sourceTitle: card.sourceTitle.trim(),
        sourceUrl: card.sourceUrl.trim(),
        ankiNoteId: card.ankiNoteId,
        ankiSentAt: card.ankiSentAt,
        createdAt: card.createdAt,
      });
      inserted++;
    }

    return { inserted, skipped };
  },
});

/**
 * Deletes a mined card record owned by the signed-in user.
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
    await ctx.db.delete(args.id);
    return { deleted: true };
  },
});
