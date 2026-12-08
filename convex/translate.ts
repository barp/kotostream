import { ConvexError, v } from 'convex/values';
import { internal } from './_generated/api';
import { action } from './_generated/server';
import {
  buildTranslationSystemPrompt,
  buildTranslationUserPrompt,
  cleanLlmTranslation,
  computeTranslationCacheKey,
} from './lib/aiHelpers';
import { resolveConfiguredTranslationModel } from './lib/plans';

const MAX_SENTENCE_CHARS = 500;

export interface TranslateSentenceResult {
  translation: string;
  providerUsed: 'kotostream_cloud' | 'none';
  model: string;
  cached: boolean;
  remaining: number;
}

export const translateSentence = action({
  args: {
    sentence: v.string(),
    targetLang: v.optional(v.string()),
    targetWord: v.optional(v.string()),
    contextBefore: v.optional(v.array(v.string())),
    contextAfter: v.optional(v.array(v.string())),
    showTitle: v.optional(v.string()),
  },
  handler: async (ctx, args): Promise<TranslateSentenceResult> => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) {
      throw new ConvexError({ code: 'UNAUTHORIZED', message: 'Sign in to use KotoStream Cloud translation.' });
    }

    const cleanedSentence = args.sentence.trim();
    if (!cleanedSentence) {
      return { translation: '', providerUsed: 'none', model: '', cached: false, remaining: 0 };
    }
    if (cleanedSentence.length > MAX_SENTENCE_CHARS) {
      throw new ConvexError({
        code: 'INVALID_INPUT',
        message: `Sentence exceeds maximum length of ${MAX_SENTENCE_CHARS} characters.`,
      });
    }

    const targetLang = (args.targetLang?.trim() || 'en').slice(0, 16);

    // 1. Atomically enforce rate limit + monthly quota
    const quota = await ctx.runMutation(internal.internal.consumeTranslationQuota, {
      tokenIdentifier: identity.tokenIdentifier,
      email: identity.email,
      name: identity.name,
    });

    const model = resolveConfiguredTranslationModel(process.env.TRANSLATION_MODEL);
    const translationCtx = {
      targetWord: args.targetWord,
      contextBefore: args.contextBefore,
      contextAfter: args.contextAfter,
      showTitle: args.showTitle,
    };

    // 2. Check shared translation cache first
    const cacheKey = await computeTranslationCacheKey({
      sentence: cleanedSentence,
      targetLang,
      model,
      ctx: translationCtx,
    });

    const cachedDoc = await ctx.runQuery(internal.internal.getCachedTranslation, { cacheKey });
    if (cachedDoc) {
      await ctx.runMutation(internal.internal.touchCachedTranslation, { id: cachedDoc._id });
      return {
        translation: cachedDoc.translation,
        providerUsed: 'kotostream_cloud',
        model: cachedDoc.model,
        cached: true,
        remaining: quota.remaining,
      };
    }

    // 3. Call OpenRouter using the server-side API key
    const apiKey = process.env.OPENROUTER_API_KEY?.trim();
    if (!apiKey) {
      await ctx.runMutation(internal.internal.refundTranslationQuota, {
        userId: quota.userId,
        periodKey: quota.periodKey,
      });
      throw new ConvexError({
        code: 'SERVER_MISCONFIGURED',
        message: 'OPENROUTER_API_KEY is not configured on the Convex deployment.',
      });
    }

    try {
      const payload: Record<string, unknown> = {
        model,
        temperature: 0.2,
        max_tokens: 260,
        messages: [
          { role: 'system', content: buildTranslationSystemPrompt(targetLang) },
          { role: 'user', content: buildTranslationUserPrompt(cleanedSentence, translationCtx) },
        ],
      };

      const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
          'X-Title': 'KotoStream Cloud',
        },
        body: JSON.stringify(payload),
      });

      if (!res.ok) {
        const errBody = await res.text().catch(() => '');
        throw new Error(`OpenRouter translation error (${res.status}): ${errBody.slice(0, 200)}`);
      }

      const json = (await res.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      const raw = json.choices?.[0]?.message?.content ?? '';
      const translation = cleanLlmTranslation(raw);

      if (translation) {
        await ctx.runMutation(internal.internal.putCachedTranslation, {
          cacheKey,
          translation,
          model,
          targetLang,
        });
      }

      return {
        translation,
        providerUsed: 'kotostream_cloud',
        model,
        cached: false,
        remaining: quota.remaining,
      };
    } catch (err) {
      await ctx.runMutation(internal.internal.refundTranslationQuota, {
        userId: quota.userId,
        periodKey: quota.periodKey,
      });
      throw new ConvexError({
        code: 'UPSTREAM_ERROR',
        message: err instanceof Error ? err.message : 'Translation request failed.',
      });
    }
  },
});
