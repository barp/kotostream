import { paginationOptsValidator } from 'convex/server';
import { ConvexError, v } from 'convex/values';
import { internal } from './_generated/api';
import { internalMutation, mutation, query, type MutationCtx, type QueryCtx } from './_generated/server';
import { applyUserStatsDelta, getUserStats } from './lib/userStats';
import { wordStatusValidator } from './schema';
import { getEffectivePlan, getPlanLimits } from './lib/plans';

async function requireSyncCapableUser(ctx: QueryCtx | MutationCtx) {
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

  const effectivePlan = getEffectivePlan(user);
  if (!getPlanLimits(effectivePlan).cloudVocabSync) {
    throw new ConvexError({
      code: 'PLAN_REQUIRED',
      feature: 'cloudVocabSync',
      message: 'Cloud vocabulary sync requires a Pro or Unlimited plan.',
    });
  }

  return user;
}

/**
 * O(1) per-user vocabulary status counts from the userStats counter document.
 */
export const getStats = query({
  args: {},
  handler: async (ctx) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) {
      return { known: 0, learning: 0, ignored: 0, total: 0 };
    }

    const user = await ctx.db
      .query('users')
      .withIndex('by_token', (q) => q.eq('tokenIdentifier', identity.tokenIdentifier))
      .unique();
    if (!user) {
      return { known: 0, learning: 0, ignored: 0, total: 0 };
    }

    const stats = await getUserStats(ctx, user._id);
    return {
      known: stats.known,
      learning: stats.learning,
      ignored: stats.ignored,
      total: stats.total,
    };
  },
});

/**
 * Paginated vocabulary list for syncing large wordlists (10k+ words) safely within Convex limits.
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

    if (!getPlanLimits(getEffectivePlan(user)).cloudVocabSync) {
      return { page: [], isDone: true, continueCursor: '' };
    }

    return ctx.db
      .query('vocabEntries')
      .withIndex('by_user', (q) => q.eq('userId', user._id))
      .paginate(args.paginationOpts);
  },
});

/**
 * Incremental delta sync query: returns only vocabulary entries updated strictly after `sinceUpdatedAt`.
 * Reads 0 documents when nothing has changed since the client's last sync watermark.
 */
export const listUpdatedSince = query({
  args: {
    sinceUpdatedAt: v.number(),
    paginationOpts: paginationOptsValidator,
  },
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

    if (!getPlanLimits(getEffectivePlan(user)).cloudVocabSync) {
      return { page: [], isDone: true, continueCursor: '' };
    }

    return ctx.db
      .query('vocabEntries')
      .withIndex('by_user_updated', (q) =>
        q.eq('userId', user._id).gt('updatedAt', args.sinceUpdatedAt)
      )
      .order('asc')
      .paginate(args.paginationOpts);
  },
});

/**
 * Bounded vocabulary list for lightweight callers. Use `listPage` for full syncs.
 */
export const list = query({
  args: {},
  handler: async (ctx) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) return [];

    const user = await ctx.db
      .query('users')
      .withIndex('by_token', (q) => q.eq('tokenIdentifier', identity.tokenIdentifier))
      .unique();
    if (!user) return [];

    if (!getPlanLimits(getEffectivePlan(user)).cloudVocabSync) {
      return [];
    }

    return ctx.db
      .query('vocabEntries')
      .withIndex('by_user', (q) => q.eq('userId', user._id))
      .take(2000);
  },
});

/**
 * Upserts a single vocabulary entry (e.g. when user marks a word Known/Learning/Ignored).
 */
export const upsert = mutation({
  args: {
    word: v.string(),
    reading: v.string(),
    meaning: v.string(),
    status: wordStatusValidator,
    encounters: v.optional(v.number()),
    firstSeenAt: v.optional(v.number()),
    updatedAt: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const user = await requireSyncCapableUser(ctx);
    const word = args.word.trim();
    if (!word) {
      throw new ConvexError({ code: 'INVALID_INPUT', message: 'Word cannot be empty.' });
    }

    const now = Date.now();
    const existing = await ctx.db
      .query('vocabEntries')
      .withIndex('by_user_word', (q) => q.eq('userId', user._id).eq('word', word))
      .unique();

    if (existing) {
      const nextUpdatedAt = args.updatedAt ?? now;
      if (nextUpdatedAt < existing.updatedAt) {
        return existing._id;
      }
      await ctx.db.patch(existing._id, {
        reading: args.reading,
        meaning: args.meaning,
        status: args.status,
        encounters: Math.max(existing.encounters, args.encounters ?? existing.encounters),
        updatedAt: nextUpdatedAt,
      });
      if (existing.status !== args.status) {
        await applyUserStatsDelta(ctx, user._id, {
          known: (args.status === 'known' ? 1 : 0) - (existing.status === 'known' ? 1 : 0),
          learning: (args.status === 'learning' ? 1 : 0) - (existing.status === 'learning' ? 1 : 0),
          ignored: (args.status === 'ignored' ? 1 : 0) - (existing.status === 'ignored' ? 1 : 0),
        });
      }
      return existing._id;
    }

    const insertedId = await ctx.db.insert('vocabEntries', {
      userId: user._id,
      word,
      reading: args.reading,
      meaning: args.meaning,
      status: args.status,
      encounters: args.encounters ?? 1,
      firstSeenAt: args.firstSeenAt ?? now,
      updatedAt: args.updatedAt ?? now,
    });
    await applyUserStatsDelta(ctx, user._id, {
      known: args.status === 'known' ? 1 : 0,
      learning: args.status === 'learning' ? 1 : 0,
      ignored: args.status === 'ignored' ? 1 : 0,
    });
    return insertedId;
  },
});

/**
 * Last-write-wins batch merge for initial cloud sync or Migaku vocabulary imports (up to 500 entries per call).
 */
export const bulkSync = mutation({
  args: {
    entries: v.array(
      v.object({
        word: v.string(),
        reading: v.string(),
        meaning: v.string(),
        status: wordStatusValidator,
        encounters: v.number(),
        firstSeenAt: v.number(),
        updatedAt: v.number(),
      })
    ),
  },
  handler: async (ctx, { entries }) => {
    const user = await requireSyncCapableUser(ctx);
    if (entries.length > 500) {
      throw new ConvexError({ code: 'INVALID_INPUT', message: 'Send at most 500 entries per bulkSync batch.' });
    }

    let inserted = 0;
    let updated = 0;
    let skipped = 0;
    let knownDelta = 0;
    let learningDelta = 0;
    let ignoredDelta = 0;

    for (const entry of entries) {
      const word = entry.word.trim();
      if (!word) {
        skipped++;
        continue;
      }

      const existing = await ctx.db
        .query('vocabEntries')
        .withIndex('by_user_word', (q) => q.eq('userId', user._id).eq('word', word))
        .unique();

      if (existing) {
        if (entry.updatedAt > existing.updatedAt) {
          await ctx.db.patch(existing._id, {
            reading: entry.reading || existing.reading,
            meaning: entry.meaning || existing.meaning,
            status: entry.status,
            encounters: Math.max(existing.encounters, entry.encounters),
            updatedAt: entry.updatedAt,
          });
          if (existing.status !== entry.status) {
            if (existing.status === 'known') knownDelta--;
            else if (existing.status === 'learning') learningDelta--;
            else if (existing.status === 'ignored') ignoredDelta--;
            if (entry.status === 'known') knownDelta++;
            else if (entry.status === 'learning') learningDelta++;
            else if (entry.status === 'ignored') ignoredDelta++;
          }
          updated++;
        } else {
          skipped++;
        }
      } else {
        await ctx.db.insert('vocabEntries', {
          userId: user._id,
          word,
          reading: entry.reading,
          meaning: entry.meaning,
          status: entry.status,
          encounters: entry.encounters,
          firstSeenAt: entry.firstSeenAt,
          updatedAt: entry.updatedAt,
        });
        if (entry.status === 'known') knownDelta++;
        else if (entry.status === 'learning') learningDelta++;
        else if (entry.status === 'ignored') ignoredDelta++;
        inserted++;
      }
    }

    await applyUserStatsDelta(ctx, user._id, {
      known: knownDelta,
      learning: learningDelta,
      ignored: ignoredDelta,
    });

    return { inserted, updated, skipped };
  },
});

/**
 * Recomputes userStats counters from existing vocabEntries + minedCards in lightweight 1000-row batches.
 */
export const recomputeUserStatsBatch = internalMutation({
  args: {
    phase: v.optional(v.union(v.literal('reset'), v.literal('vocab'), v.literal('cards'))),
    cursor: v.optional(v.union(v.string(), v.null())),
  },
  handler: async (ctx, args) => {
    const phase = args.phase ?? 'reset';

    if (phase === 'reset') {
      const existingStats = await ctx.db.query('userStats').take(500);
      for (const doc of existingStats) {
        await ctx.db.patch(doc._id, {
          knownCount: 0,
          learningCount: 0,
          ignoredCount: 0,
          minedCardsCount: 0,
          updatedAt: Date.now(),
        });
      }
      await ctx.scheduler.runAfter(0, internal.vocab.recomputeUserStatsBatch, {
        phase: 'vocab',
        cursor: null,
      });
      return { phase: 'reset', processed: existingStats.length, isDone: false };
    }

    if (phase === 'vocab') {
      const page = await ctx.db
        .query('vocabEntries')
        .paginate({ numItems: 1000, cursor: args.cursor ?? null });

      const deltas = new Map<string, { known: number; learning: number; ignored: number }>();
      for (const doc of page.page) {
        const key = doc.userId;
        const cur = deltas.get(key) ?? { known: 0, learning: 0, ignored: 0 };
        if (doc.status === 'known') cur.known++;
        else if (doc.status === 'learning') cur.learning++;
        else if (doc.status === 'ignored') cur.ignored++;
        deltas.set(key, cur);
      }
      for (const [userId, d] of deltas) {
        await applyUserStatsDelta(ctx, userId as typeof page.page[number]['userId'], d);
      }

      if (!page.isDone && page.continueCursor) {
        await ctx.scheduler.runAfter(0, internal.vocab.recomputeUserStatsBatch, {
          phase: 'vocab',
          cursor: page.continueCursor,
        });
      } else {
        await ctx.scheduler.runAfter(0, internal.vocab.recomputeUserStatsBatch, {
          phase: 'cards',
          cursor: null,
        });
      }
      return { phase: 'vocab', processed: page.page.length, isDone: false };
    }

    const page = await ctx.db
      .query('minedCards')
      .paginate({ numItems: 1000, cursor: args.cursor ?? null });

    const cardDeltas = new Map<string, number>();
    for (const doc of page.page) {
      cardDeltas.set(doc.userId, (cardDeltas.get(doc.userId) ?? 0) + 1);
    }
    for (const [userId, count] of cardDeltas) {
      await applyUserStatsDelta(ctx, userId as typeof page.page[number]['userId'], { minedCards: count });
    }

    if (!page.isDone && page.continueCursor) {
      await ctx.scheduler.runAfter(0, internal.vocab.recomputeUserStatsBatch, {
        phase: 'cards',
        cursor: page.continueCursor,
      });
    }
    return { phase: 'cards', processed: page.page.length, isDone: page.isDone };
  },
});
