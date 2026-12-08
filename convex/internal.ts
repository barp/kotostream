import { ConvexError, v } from 'convex/values';
import type { Id } from './_generated/dataModel';
import { internalMutation, internalQuery, type MutationCtx } from './_generated/server';
import { planValidator, subscriptionStatusValidator } from './schema';
import { getEffectivePlan, getPeriodKey, getPlanLimits } from './lib/plans';

const RATE_LIMIT_WINDOW_MS = 60_000;

async function ensureUserDoc(
  ctx: MutationCtx,
  identity: { tokenIdentifier: string; email?: string; name?: string }
) {
  const existing = await ctx.db
    .query('users')
    .withIndex('by_token', (q) => q.eq('tokenIdentifier', identity.tokenIdentifier))
    .unique();

  const now = Date.now();
  if (existing) {
    if (
      (identity.email && identity.email !== existing.email) ||
      (identity.name && identity.name !== existing.name)
    ) {
      await ctx.db.patch(existing._id, {
        email: identity.email ?? existing.email,
        name: identity.name ?? existing.name,
        updatedAt: now,
      });
    }
    return existing;
  }

  const userId = await ctx.db.insert('users', {
    tokenIdentifier: identity.tokenIdentifier,
    email: identity.email,
    name: identity.name,
    plan: 'free',
    subscriptionStatus: 'none',
    createdAt: now,
    updatedAt: now,
  });

  const created = await ctx.db.get(userId);
  if (!created) {
    throw new ConvexError({ code: 'USER_CREATE_FAILED', message: 'Failed to create user record.' });
  }
  return created;
}

async function enforceRateLimit(
  ctx: MutationCtx,
  key: string,
  maxPerMinute: number,
  nowMs: number
): Promise<void> {
  const bucket = await ctx.db
    .query('rateLimitBuckets')
    .withIndex('by_key', (q) => q.eq('key', key))
    .unique();

  if (!bucket) {
    await ctx.db.insert('rateLimitBuckets', {
      key,
      windowStartMs: nowMs,
      count: 1,
    });
    return;
  }

  if (nowMs - bucket.windowStartMs >= RATE_LIMIT_WINDOW_MS) {
    await ctx.db.patch(bucket._id, {
      windowStartMs: nowMs,
      count: 1,
    });
    return;
  }

  if (bucket.count >= maxPerMinute) {
    const retryAfterSec = Math.max(1, Math.ceil((bucket.windowStartMs + RATE_LIMIT_WINDOW_MS - nowMs) / 1000));
    throw new ConvexError({
      code: 'RATE_LIMITED',
      message: `Rate limit exceeded. Try again in ${retryAfterSec}s.`,
      retryAfterSec,
    });
  }

  await ctx.db.patch(bucket._id, {
    count: bucket.count + 1,
  });
}

async function getOrCreateUsagePeriod(ctx: MutationCtx, userId: Id<'users'>, periodKey: string, nowMs: number) {
  const existing = await ctx.db
    .query('usagePeriods')
    .withIndex('by_user_period', (q) => q.eq('userId', userId).eq('periodKey', periodKey))
    .unique();

  if (existing) return existing;

  const id = await ctx.db.insert('usagePeriods', {
    userId,
    periodKey,
    translationsCount: 0,
    sttSecondsUsed: 0,
    updatedAt: nowMs,
  });

  const created = await ctx.db.get(id);
  if (!created) {
    throw new ConvexError({ code: 'USAGE_INIT_FAILED', message: 'Failed to initialize usage period.' });
  }
  return created;
}

export const ensureUser = internalMutation({
  args: {
    tokenIdentifier: v.string(),
    email: v.optional(v.string()),
    name: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const user = await ensureUserDoc(ctx, args);
    return user._id;
  },
});

export const getUserByToken = internalQuery({
  args: { tokenIdentifier: v.string() },
  handler: async (ctx, { tokenIdentifier }) => {
    return ctx.db
      .query('users')
      .withIndex('by_token', (q) => q.eq('tokenIdentifier', tokenIdentifier))
      .unique();
  },
});

export const consumeTranslationQuota = internalMutation({
  args: {
    tokenIdentifier: v.string(),
    email: v.optional(v.string()),
    name: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const now = Date.now();
    const user = await ensureUserDoc(ctx, args);
    const effectivePlan = getEffectivePlan(user, now);
    const limits = getPlanLimits(effectivePlan);

    await enforceRateLimit(ctx, `translate:${user._id}`, limits.translateRequestsPerMinute, now);

    const periodKey = getPeriodKey(now);
    const usage = await getOrCreateUsagePeriod(ctx, user._id, periodKey, now);

    if (usage.translationsCount >= limits.translationsPerMonth) {
      throw new ConvexError({
        code: 'QUOTA_EXCEEDED',
        feature: 'translate',
        plan: effectivePlan,
        limit: limits.translationsPerMonth,
        message: `Monthly translation limit reached (${limits.translationsPerMonth}). Upgrade your plan for higher limits.`,
      });
    }

    const nextCount = usage.translationsCount + 1;
    await ctx.db.patch(usage._id, {
      translationsCount: nextCount,
      updatedAt: now,
    });

    return {
      userId: user._id,
      effectivePlan,
      periodKey,
      remaining: Math.max(0, limits.translationsPerMonth - nextCount),
    };
  },
});

export const refundTranslationQuota = internalMutation({
  args: {
    userId: v.id('users'),
    periodKey: v.string(),
  },
  handler: async (ctx, { userId, periodKey }) => {
    const usage = await ctx.db
      .query('usagePeriods')
      .withIndex('by_user_period', (q) => q.eq('userId', userId).eq('periodKey', periodKey))
      .unique();
    if (!usage) return;

    await ctx.db.patch(usage._id, {
      translationsCount: Math.max(0, usage.translationsCount - 1),
      updatedAt: Date.now(),
    });
  },
});

export const reserveSttQuota = internalMutation({
  args: {
    tokenIdentifier: v.string(),
    email: v.optional(v.string()),
    name: v.optional(v.string()),
    durationSec: v.number(),
  },
  handler: async (ctx, args) => {
    const now = Date.now();
    const user = await ensureUserDoc(ctx, args);
    const effectivePlan = getEffectivePlan(user, now);
    const limits = getPlanLimits(effectivePlan);

    await enforceRateLimit(ctx, `stt:${user._id}`, limits.sttRequestsPerMinute, now);

    const safeDurationSec = Math.max(1, Math.min(600, Math.ceil(args.durationSec)));
    const periodKey = getPeriodKey(now);
    const usage = await getOrCreateUsagePeriod(ctx, user._id, periodKey, now);

    if (usage.sttSecondsUsed + safeDurationSec > limits.sttSecondsPerMonth) {
      throw new ConvexError({
        code: 'QUOTA_EXCEEDED',
        feature: 'stt',
        plan: effectivePlan,
        limitSec: limits.sttSecondsPerMonth,
        usedSec: usage.sttSecondsUsed,
        message: `Monthly AI transcription limit reached (${Math.round(limits.sttSecondsPerMonth / 60)} min). Upgrade your plan for more transcription time.`,
      });
    }

    const nextUsed = usage.sttSecondsUsed + safeDurationSec;
    await ctx.db.patch(usage._id, {
      sttSecondsUsed: nextUsed,
      updatedAt: now,
    });

    return {
      userId: user._id,
      effectivePlan,
      periodKey,
      reservedSec: safeDurationSec,
      remainingSec: Math.max(0, limits.sttSecondsPerMonth - nextUsed),
    };
  },
});

export const refundSttQuota = internalMutation({
  args: {
    userId: v.id('users'),
    periodKey: v.string(),
    refundSec: v.number(),
  },
  handler: async (ctx, { userId, periodKey, refundSec }) => {
    const usage = await ctx.db
      .query('usagePeriods')
      .withIndex('by_user_period', (q) => q.eq('userId', userId).eq('periodKey', periodKey))
      .unique();
    if (!usage) return;

    await ctx.db.patch(usage._id, {
      sttSecondsUsed: Math.max(0, usage.sttSecondsUsed - Math.max(0, refundSec)),
      updatedAt: Date.now(),
    });
  },
});

export const getCachedTranslation = internalQuery({
  args: { cacheKey: v.string() },
  handler: async (ctx, { cacheKey }) => {
    return ctx.db
      .query('translationCache')
      .withIndex('by_cache_key', (q) => q.eq('cacheKey', cacheKey))
      .unique();
  },
});

export const touchCachedTranslation = internalMutation({
  args: { id: v.id('translationCache') },
  handler: async (ctx, { id }) => {
    const doc = await ctx.db.get(id);
    if (!doc) return;
    await ctx.db.patch(id, {
      hitCount: doc.hitCount + 1,
      lastHitAt: Date.now(),
    });
  },
});

export const putCachedTranslation = internalMutation({
  args: {
    cacheKey: v.string(),
    translation: v.string(),
    model: v.string(),
    targetLang: v.string(),
  },
  handler: async (ctx, args) => {
    const now = Date.now();
    const existing = await ctx.db
      .query('translationCache')
      .withIndex('by_cache_key', (q) => q.eq('cacheKey', args.cacheKey))
      .unique();

    if (existing) {
      await ctx.db.patch(existing._id, {
        translation: args.translation,
        hitCount: existing.hitCount + 1,
        lastHitAt: now,
      });
      return existing._id;
    }

    return ctx.db.insert('translationCache', {
      cacheKey: args.cacheKey,
      translation: args.translation,
      model: args.model,
      targetLang: args.targetLang,
      hitCount: 1,
      createdAt: now,
      lastHitAt: now,
    });
  },
});

export const pruneTranslationCache = internalMutation({
  args: { olderThanMs: v.number() },
  handler: async (ctx, { olderThanMs }) => {
    const cutoff = Date.now() - olderThanMs;
    const stale = await ctx.db
      .query('translationCache')
      .withIndex('by_last_hit', (q) => q.lt('lastHitAt', cutoff))
      .take(500);

    for (const doc of stale) {
      await ctx.db.delete(doc._id);
    }
    return { deleted: stale.length };
  },
});

export const syncSubscriptionFromWebhook = internalMutation({
  args: {
    tokenIdentifier: v.optional(v.string()),
    billingCustomerId: v.optional(v.string()),
    billingSubscriptionId: v.optional(v.string()),
    plan: planValidator,
    subscriptionStatus: subscriptionStatusValidator,
    currentPeriodEnd: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    let user = args.tokenIdentifier
      ? await ctx.db
          .query('users')
          .withIndex('by_token', (q) => q.eq('tokenIdentifier', args.tokenIdentifier!))
          .unique()
      : null;

    if (!user && args.billingSubscriptionId) {
      user = await ctx.db
        .query('users')
        .withIndex('by_billing_subscription', (q) =>
          q.eq('billingSubscriptionId', args.billingSubscriptionId!)
        )
        .unique();
    }

    if (!user && args.billingCustomerId) {
      user = await ctx.db
        .query('users')
        .withIndex('by_billing_customer', (q) => q.eq('billingCustomerId', args.billingCustomerId!))
        .unique();
    }

    if (!user) {
      return { updated: false, reason: 'user_not_found' as const };
    }

    await ctx.db.patch(user._id, {
      plan: args.plan,
      subscriptionStatus: args.subscriptionStatus,
      billingCustomerId: args.billingCustomerId ?? user.billingCustomerId,
      billingSubscriptionId: args.billingSubscriptionId ?? user.billingSubscriptionId,
      currentPeriodEnd: args.currentPeriodEnd ?? user.currentPeriodEnd,
      updatedAt: Date.now(),
    });

    return { updated: true, userId: user._id };
  },
});
