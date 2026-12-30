import { defineSchema, defineTable } from 'convex/server';
import { v } from 'convex/values';

export const planValidator = v.union(v.literal('free'), v.literal('pro'), v.literal('unlimited'));

export const subscriptionStatusValidator = v.union(
  v.literal('none'),
  v.literal('active'),
  v.literal('trialing'),
  v.literal('past_due'),
  v.literal('canceled')
);

export const wordStatusValidator = v.union(
  v.literal('unknown'),
  v.literal('learning'),
  v.literal('known'),
  v.literal('ignored')
);

export const podcastEpisodeKindValidator = v.union(
  v.literal('condensed'),
  v.literal('anki_booster')
);

export const episodePlatformValidator = v.union(
  v.literal('netflix'),
  v.literal('youtube'),
  v.literal('prime'),
  v.literal('other')
);

export const targetLanguageValidator = v.union(
  v.literal('ja'),
  v.literal('ko'),
  v.literal('zh')
);

export default defineSchema({
  users: defineTable({
    tokenIdentifier: v.string(),
    email: v.optional(v.string()),
    name: v.optional(v.string()),
    plan: planValidator,
    subscriptionStatus: subscriptionStatusValidator,
    billingCustomerId: v.optional(v.string()),
    billingSubscriptionId: v.optional(v.string()),
    currentPeriodEnd: v.optional(v.number()),
    ankiSettingsJson: v.optional(v.string()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index('by_token', ['tokenIdentifier'])
    .index('by_billing_customer', ['billingCustomerId'])
    .index('by_billing_subscription', ['billingSubscriptionId']),

  usagePeriods: defineTable({
    userId: v.id('users'),
    /** YYYY-MM UTC billing/usage period key */
    periodKey: v.string(),
    translationsCount: v.number(),
    sttSecondsUsed: v.number(),
    updatedAt: v.number(),
  }).index('by_user_period', ['userId', 'periodKey']),

  translationCache: defineTable({
    cacheKey: v.string(),
    translation: v.string(),
    model: v.string(),
    targetLang: v.string(),
    hitCount: v.number(),
    createdAt: v.number(),
    lastHitAt: v.number(),
  })
    .index('by_cache_key', ['cacheKey'])
    .index('by_last_hit', ['lastHitAt']),

  vocabEntries: defineTable({
    userId: v.id('users'),
    word: v.string(),
    reading: v.string(),
    meaning: v.string(),
    status: wordStatusValidator,
    encounters: v.number(),
    firstSeenAt: v.number(),
    updatedAt: v.number(),
  })
    .index('by_user', ['userId'])
    .index('by_user_word', ['userId', 'word'])
    .index('by_user_updated', ['userId', 'updatedAt']),

  minedCards: defineTable({
    userId: v.id('users'),
    word: v.string(),
    surfaceWord: v.optional(v.string()),
    reading: v.string(),
    meaning: v.string(),
    sentence: v.string(),
    translation: v.optional(v.string()),
    notes: v.optional(v.string()),
    cardType: v.optional(v.union(v.literal('word'), v.literal('sentence'), v.literal('audio_sentence'))),
    sourceTitle: v.string(),
    sourceUrl: v.string(),
    screenshotStorageId: v.optional(v.id('_storage')),
    screenshotFormat: v.optional(v.union(v.literal('webp'), v.literal('jpeg'), v.literal('png'))),
    audioStorageId: v.optional(v.id('_storage')),
    audioMimeType: v.optional(v.string()),
    ankiNoteId: v.optional(v.number()),
    ankiSentAt: v.optional(v.number()),
    createdAt: v.number(),
  })
    .index('by_user_created', ['userId', 'createdAt'])
    .index('by_user_word', ['userId', 'word']),

  podcastFeedTokens: defineTable({
    userId: v.id('users'),
    token: v.string(),
    createdAt: v.number(),
    rotatedAt: v.number(),
  })
    .index('by_user', ['userId'])
    .index('by_token', ['token']),

  podcastEpisodes: defineTable({
    userId: v.id('users'),
    kind: podcastEpisodeKindValidator,
    title: v.string(),
    showTitle: v.string(),
    durationSec: v.number(),
    lineCount: v.number(),
    audioStorageId: v.id('_storage'),
    mimeType: v.string(),
    bytes: v.number(),
    createdAt: v.number(),
  }).index('by_user_created', ['userId', 'createdAt']),

  episodeProfiles: defineTable({
    mediaKey: v.string(),
    title: v.string(),
    titleNorm: v.string(),
    platform: episodePlatformValidator,
    totalWords: v.number(),
    cueCount: v.number(),
    lemmasJson: v.string(),
    cueLemmaListsJson: v.string(),
    updatedAt: v.number(),
  })
    .index('by_media_key', ['mediaKey'])
    .index('by_title_norm', ['titleNorm']),

  communityTranscripts: defineTable({
    mediaKey: v.string(),
    language: targetLanguageValidator,
    title: v.string(),
    model: v.string(),
    /** Strictly AI-generated STT tracks only (never DRM/platform TTML) */
    source: v.literal('ai_stt'),
    durationSec: v.number(),
    cueCount: v.number(),
    /** Compact JSON array of [startSec, endSec, text] tuples */
    cuesJson: v.string(),
    avgOffsetSec: v.number(),
    offsetVoteCount: v.number(),
    contributorCount: v.number(),
    hitCount: v.number(),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index('by_media_key_lang', ['mediaKey', 'language'])
    .index('by_updated', ['updatedAt']),

  rateLimitBuckets: defineTable({
    key: v.string(),
    windowStartMs: v.number(),
    count: v.number(),
  }).index('by_key', ['key']),

  userStats: defineTable({
    userId: v.id('users'),
    knownCount: v.number(),
    learningCount: v.number(),
    ignoredCount: v.number(),
    minedCardsCount: v.number(),
    updatedAt: v.number(),
  }).index('by_user', ['userId']),
});
