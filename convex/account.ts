import { ConvexError } from 'convex/values';
import { mutation, query } from './_generated/server';
import { getEffectivePlan, getPeriodKey, getPlanLimits } from './lib/plans';

/**
 * Ensures the signed-in user has a profile row in Convex.
 * Call once after sign-in from the extension popup/dashboard or web app.
 */
export const ensureAccount = mutation({
  args: {},
  handler: async (ctx) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) {
      throw new ConvexError({ code: 'UNAUTHORIZED', message: 'Sign in required.' });
    }

    const existing = await ctx.db
      .query('users')
      .withIndex('by_token', (q) => q.eq('tokenIdentifier', identity.tokenIdentifier))
      .unique();

    const now = Date.now();
    if (existing) {
      await ctx.db.patch(existing._id, {
        email: identity.email ?? existing.email,
        name: identity.name ?? existing.name,
        updatedAt: now,
      });
      return existing._id;
    }

    return ctx.db.insert('users', {
      tokenIdentifier: identity.tokenIdentifier,
      email: identity.email,
      name: identity.name,
      plan: 'free',
      subscriptionStatus: 'none',
      createdAt: now,
      updatedAt: now,
    });
  },
});

/**
 * Reactive account & quota query for the extension popup, dashboard, and web app.
 * Automatically updates in real time when subscriptions change or usage is consumed.
 */
export const getMe = query({
  args: {},
  handler: async (ctx) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) return null;

    const user = await ctx.db
      .query('users')
      .withIndex('by_token', (q) => q.eq('tokenIdentifier', identity.tokenIdentifier))
      .unique();

    const now = Date.now();
    const periodKey = getPeriodKey(now);

    if (!user) {
      const limits = getPlanLimits('free');
      return {
        isInitialized: false,
        email: identity.email ?? null,
        name: identity.name ?? null,
        plan: 'free' as const,
        effectivePlan: 'free' as const,
        subscriptionStatus: 'none' as const,
        currentPeriodEnd: null,
        limits,
        usage: {
          periodKey,
          translationsCount: 0,
          translationsRemaining: limits.translationsPerMonth,
          sttSecondsUsed: 0,
          sttSecondsRemaining: limits.sttSecondsPerMonth,
        },
      };
    }

    const effectivePlan = getEffectivePlan(user, now);
    const limits = getPlanLimits(effectivePlan);
    const usage = await ctx.db
      .query('usagePeriods')
      .withIndex('by_user_period', (q) => q.eq('userId', user._id).eq('periodKey', periodKey))
      .unique();

    const translationsCount = usage?.translationsCount ?? 0;
    const sttSecondsUsed = usage?.sttSecondsUsed ?? 0;

    return {
      isInitialized: true,
      email: user.email ?? null,
      name: user.name ?? null,
      plan: user.plan,
      effectivePlan,
      subscriptionStatus: user.subscriptionStatus,
      currentPeriodEnd: user.currentPeriodEnd ?? null,
      limits,
      usage: {
        periodKey,
        translationsCount,
        translationsRemaining: Math.max(0, limits.translationsPerMonth - translationsCount),
        sttSecondsUsed,
        sttSecondsRemaining: Math.max(0, limits.sttSecondsPerMonth - sttSecondsUsed),
      },
    };
  },
});
