export type PlanId = 'free' | 'pro' | 'unlimited';
export type SubscriptionStatus = 'none' | 'active' | 'trialing' | 'past_due' | 'canceled';

export interface PlanLimits {
  translationsPerMonth: number;
  sttSecondsPerMonth: number;
  translateRequestsPerMinute: number;
  sttRequestsPerMinute: number;
  cloudVocabSync: boolean;
  defaultTranslationModel: string;
  defaultSttModel: string;
}

export const DEFAULT_TRANSLATION_MODEL = 'openai/gpt-4.1-mini';

export const PLAN_LIMITS: Record<PlanId, PlanLimits> = {
  free: {
    translationsPerMonth: 50,
    sttSecondsPerMonth: 300, // 5 minutes / month
    translateRequestsPerMinute: 10,
    sttRequestsPerMinute: 10,
    cloudVocabSync: false,
    defaultTranslationModel: DEFAULT_TRANSLATION_MODEL,
    defaultSttModel: 'openai/whisper-large-v3-turbo',
  },
  pro: {
    translationsPerMonth: 5_000,
    sttSecondsPerMonth: 36_000, // 10 hours / month
    translateRequestsPerMinute: 60,
    sttRequestsPerMinute: 45,
    cloudVocabSync: true,
    defaultTranslationModel: DEFAULT_TRANSLATION_MODEL,
    defaultSttModel: 'openai/whisper-large-v3-turbo',
  },
  unlimited: {
    translationsPerMonth: 25_000,
    sttSecondsPerMonth: 180_000, // 50 hours / month
    translateRequestsPerMinute: 120,
    sttRequestsPerMinute: 90,
    cloudVocabSync: true,
    defaultTranslationModel: DEFAULT_TRANSLATION_MODEL,
    defaultSttModel: 'openai/whisper-large-v3-turbo',
  },
};

export const ALLOWED_STT_MODELS = new Set([
  'openai/whisper-large-v3-turbo',
  'openai/whisper-large-v3',
  'microsoft/mai-transcribe-2',
  'elevenlabs/scribe-v2',
  'google/gemini-3.8-flash',
]);

/**
 * Returns the UTC YYYY-MM period key for a given timestamp.
 */
export function getPeriodKey(nowMs: number = Date.now()): string {
  const date = new Date(nowMs);
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  return `${year}-${month}`;
}

/**
 * Resolves the effective plan for a user, automatically downgrading expired or canceled
 * subscriptions back to 'free'.
 */
export function getEffectivePlan(
  user: {
    plan: PlanId;
    subscriptionStatus: SubscriptionStatus;
    currentPeriodEnd?: number;
  },
  nowMs: number = Date.now()
): PlanId {
  if (user.plan === 'free') return 'free';

  const activeStatuses: SubscriptionStatus[] = ['active', 'trialing'];
  if (!activeStatuses.includes(user.subscriptionStatus)) {
    // Allow grace access until currentPeriodEnd if canceled mid-cycle
    if (user.subscriptionStatus === 'canceled' && user.currentPeriodEnd && user.currentPeriodEnd > nowMs) {
      return user.plan;
    }
    return 'free';
  }

  if (user.currentPeriodEnd && user.currentPeriodEnd < nowMs) {
    return 'free';
  }

  return user.plan;
}

export function getPlanLimits(plan: PlanId): PlanLimits {
  return PLAN_LIMITS[plan];
}

export function resolveConfiguredTranslationModel(envModel?: string): string {
  const trimmed = envModel?.trim();
  return trimmed || DEFAULT_TRANSLATION_MODEL;
}

export function resolveSttModel(requested: string | undefined, plan: PlanId): string {
  const trimmed = requested?.trim();
  if (trimmed && ALLOWED_STT_MODELS.has(trimmed)) {
    return trimmed;
  }
  return PLAN_LIMITS[plan].defaultSttModel;
}
