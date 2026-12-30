import { ConvexError, v } from 'convex/values';
import { mutation, query } from './_generated/server';
import { getEffectivePlan, getPeriodKey, getPlanLimits } from './lib/plans';

const MAX_ANKI_SETTINGS_JSON_BYTES = 16_384;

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

/**
 * Returns the signed-in user's cloud-synced AnkiConnect settings JSON (deck, note type,
 * field mapping, furigana format, etc.) shared between the Chrome extension and VN desktop client.
 */
export const getAnkiSettings = query({
  args: {},
  handler: async (ctx) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) return null;

    const user = await ctx.db
      .query('users')
      .withIndex('by_token', (q) => q.eq('tokenIdentifier', identity.tokenIdentifier))
      .unique();

    return user?.ankiSettingsJson ?? null;
  },
});

/**
 * Persists the signed-in user's AnkiConnect settings JSON to Convex Cloud so the Chrome
 * extension and VN desktop client stay automatically in sync.
 */
export const saveAnkiSettings = mutation({
  args: {
    ankiSettingsJson: v.string(),
  },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) {
      throw new ConvexError({ code: 'UNAUTHORIZED', message: 'Sign in required.' });
    }
    if (args.ankiSettingsJson.length > MAX_ANKI_SETTINGS_JSON_BYTES) {
      throw new ConvexError({
        code: 'INVALID_ARGUMENT',
        message: 'Anki settings payload is too large.',
      });
    }
    try {
      JSON.parse(args.ankiSettingsJson);
    } catch {
      throw new ConvexError({
        code: 'INVALID_ARGUMENT',
        message: 'Invalid Anki settings JSON.',
      });
    }

    const existing = await ctx.db
      .query('users')
      .withIndex('by_token', (q) => q.eq('tokenIdentifier', identity.tokenIdentifier))
      .unique();

    const now = Date.now();
    if (existing) {
      await ctx.db.patch(existing._id, {
        ankiSettingsJson: args.ankiSettingsJson,
        updatedAt: now,
      });
      return { saved: true, updatedAt: now };
    }

    await ctx.db.insert('users', {
      tokenIdentifier: identity.tokenIdentifier,
      email: identity.email,
      name: identity.name,
      plan: 'free',
      subscriptionStatus: 'none',
      ankiSettingsJson: args.ankiSettingsJson,
      createdAt: now,
      updatedAt: now,
    });
    return { saved: true, updatedAt: now };
  },
});
