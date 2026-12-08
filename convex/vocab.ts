import { paginationOptsValidator } from 'convex/server';
import { ConvexError, v } from 'convex/values';
import { mutation, query, type MutationCtx, type QueryCtx } from './_generated/server';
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
      return existing._id;
    }

    return ctx.db.insert('vocabEntries', {
      userId: user._id,
      word,
      reading: args.reading,
      meaning: args.meaning,
      status: args.status,
      encounters: args.encounters ?? 1,
      firstSeenAt: args.firstSeenAt ?? now,
      updatedAt: args.updatedAt ?? now,
    });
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
        inserted++;
      }
    }

    return { inserted, updated, skipped };
  },
});
