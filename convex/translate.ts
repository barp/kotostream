import { ConvexError, v } from 'convex/values';
import { api, internal } from './_generated/api';
import { action } from './_generated/server';
import { targetLanguageValidator } from './schema';
import {
  buildMonolingualSystemPrompt,
  buildMonolingualUserPrompt,
  buildSceneOcrSystemPrompt,
  buildSceneOcrUserMessageContent,
  buildSubtextSystemPrompt,
  buildSubtextUserMessageContent,
  buildTranslationSystemPrompt,
  buildTranslationUserPrompt,
  cleanLlmTranslation,
  computeMonolingualCacheKey,
  computeSceneOcrCacheKey,
  computeSubtextCacheKey,
  computeTranslationCacheKey,
  getKnownVocabBand,
  parseMonolingualGlossJson,
  parseSceneOcrJson,
  parseSubtextJson,
  sanitizeScreenshotDataUrl,
  type PixelRubyRegion,
} from './lib/aiHelpers';
import { resolveConfiguredTranslationModel } from './lib/plans';

const MAX_SENTENCE_CHARS = 500;
const MAX_CONTEXT_LINE_CHARS = 300;
const MAX_SHOW_TITLE_CHARS = 200;
const MAX_TARGET_WORD_CHARS = 100;

export interface TranslateSentenceResult {
  translation: string;
  providerUsed: 'kotostream_cloud' | 'none';
  model: string;
  cached: boolean;
  remaining: number;
}

export interface AnalyzeSubtextResult {
  whoToWhom: string;
  registerShift: string;
  whyItStings: string;
  literalVsActual?: string;
  providerUsed: 'kotostream_cloud' | 'none';
  model: string;
  cached: boolean;
  remaining?: number;
}

export interface GenerateMonolingualGlossResult {
  word: string;
  glossJp: string;
  exampleJp?: string;
  knownBand?: string;
  providerUsed: 'kotostream_cloud' | 'none';
  model: string;
  cached: boolean;
  remaining?: number;
}

export interface AnalyzeSceneOcrResult {
  regions: PixelRubyRegion[];
  providerUsed: 'kotostream_cloud' | 'none';
  model: string;
  cached: boolean;
  remaining?: number;
}

function capContextLines(lines: string[] | undefined, maxCount: number, fromEnd: boolean): string[] | undefined {
  if (!lines || lines.length === 0) return undefined;
  const cleaned = lines
    .map((l) => l.trim().slice(0, MAX_CONTEXT_LINE_CHARS))
    .filter(Boolean);
  if (cleaned.length === 0) return undefined;
  return fromEnd ? cleaned.slice(-maxCount) : cleaned.slice(0, maxCount);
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
    const model = resolveConfiguredTranslationModel(process.env.TRANSLATION_MODEL);
    const translationCtx = {
      targetWord: args.targetWord?.trim().slice(0, MAX_TARGET_WORD_CHARS) || undefined,
      contextBefore: capContextLines(args.contextBefore, 3, true),
      contextAfter: capContextLines(args.contextAfter, 1, false),
      showTitle: args.showTitle?.trim().slice(0, MAX_SHOW_TITLE_CHARS) || undefined,
    };

    // 1. Check shared translation cache BEFORE consuming quota
    const cacheKey = await computeTranslationCacheKey({
      sentence: cleanedSentence,
      targetLang,
      model,
      ctx: translationCtx,
    });

    const cachedDoc = await ctx.runQuery(internal.internal.getCachedTranslation, { cacheKey });
    if (cachedDoc) {
      await ctx.runMutation(internal.internal.touchCachedTranslation, { id: cachedDoc._id });
      const account = await ctx.runQuery(api.account.getMe, {});
      return {
        translation: cachedDoc.translation,
        providerUsed: 'kotostream_cloud',
        model: cachedDoc.model,
        cached: true,
        remaining: account?.usage?.translationsRemaining ?? 0,
      };
    }

    // 2. Cache miss: atomically enforce rate limit + monthly quota
    const quota = await ctx.runMutation(internal.internal.consumeTranslationQuota, {
      tokenIdentifier: identity.tokenIdentifier,
      email: identity.email,
      name: identity.name,
    });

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

export const analyzeSubtext = action({
  args: {
    sentence: v.string(),
    targetWord: v.optional(v.string()),
    contextBefore: v.optional(v.array(v.string())),
    contextAfter: v.optional(v.array(v.string())),
    showTitle: v.optional(v.string()),
    screenshotDataUrl: v.optional(v.string()),
    targetLang: v.optional(v.string()),
  },
  handler: async (ctx, args): Promise<AnalyzeSubtextResult> => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) {
      throw new ConvexError({ code: 'UNAUTHORIZED', message: 'Sign in to use KotoStream Cloud Subtext Lens.' });
    }

    const cleanedSentence = args.sentence.trim();
    if (!cleanedSentence) {
      return {
        whoToWhom: '',
        registerShift: '',
        whyItStings: '',
        providerUsed: 'none',
        model: '',
        cached: false,
      };
    }
    if (cleanedSentence.length > MAX_SENTENCE_CHARS) {
      throw new ConvexError({
        code: 'INVALID_INPUT',
        message: `Sentence exceeds maximum length of ${MAX_SENTENCE_CHARS} characters.`,
      });
    }

    const targetLang = (args.targetLang?.trim() || 'en').slice(0, 16);
    const model = resolveConfiguredTranslationModel(process.env.TRANSLATION_MODEL);
    const subtextCtx = {
      targetWord: args.targetWord?.trim().slice(0, MAX_TARGET_WORD_CHARS) || undefined,
      contextBefore: capContextLines(args.contextBefore, 3, true),
      contextAfter: capContextLines(args.contextAfter, 2, false),
      showTitle: args.showTitle?.trim().slice(0, MAX_SHOW_TITLE_CHARS) || undefined,
    };
    const safeScreenshot = sanitizeScreenshotDataUrl(args.screenshotDataUrl);

    // 1. Check shared cache FIRST using a dedicated `subtext:v1:` key BEFORE burning quota
    const cacheKey = await computeSubtextCacheKey({
      sentence: cleanedSentence,
      targetLang,
      model,
      ctx: subtextCtx,
      screenshotDataUrl: safeScreenshot,
    });

    const cachedDoc = await ctx.runQuery(internal.internal.getCachedTranslation, { cacheKey });
    if (cachedDoc) {
      const parsedCached = parseSubtextJson(cachedDoc.translation);
      if (parsedCached.whoToWhom || parsedCached.registerShift || parsedCached.whyItStings) {
        await ctx.runMutation(internal.internal.touchCachedTranslation, { id: cachedDoc._id });
        return {
          whoToWhom: parsedCached.whoToWhom,
          registerShift: parsedCached.registerShift,
          whyItStings: parsedCached.whyItStings,
          ...(parsedCached.literalVsActual ? { literalVsActual: parsedCached.literalVsActual } : {}),
          providerUsed: 'kotostream_cloud',
          model: cachedDoc.model,
          cached: true,
        };
      }
    }

    // 2. Cache miss: enforce rate limit + monthly quota
    const quota = await ctx.runMutation(internal.internal.consumeTranslationQuota, {
      tokenIdentifier: identity.tokenIdentifier,
      email: identity.email,
      name: identity.name,
    });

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

    const requestOpenRouter = async (screenshot?: string): Promise<Response> => {
      const payload: Record<string, unknown> = {
        model,
        temperature: 0.3,
        max_tokens: 420,
        messages: [
          { role: 'system', content: buildSubtextSystemPrompt(targetLang) },
          { role: 'user', content: buildSubtextUserMessageContent(cleanedSentence, subtextCtx, screenshot) },
        ],
      };

      if (model.includes('gemini-2.5-flash')) {
        payload.reasoning = { effort: 'none' };
      }

      return fetch('https://openrouter.ai/api/v1/chat/completions', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
          'X-Title': 'KotoStream Cloud',
        },
        body: JSON.stringify(payload),
      });
    };

    try {
      let res = await requestOpenRouter(safeScreenshot);

      // If a configured model rejects image_url input, gracefully retry text-only
      if (!res.ok && safeScreenshot && (res.status === 400 || res.status === 404 || res.status === 422)) {
        res = await requestOpenRouter(undefined);
      }

      if (!res.ok) {
        const errBody = await res.text().catch(() => '');
        throw new Error(`OpenRouter subtext error (${res.status}): ${errBody.slice(0, 200)}`);
      }

      const json = (await res.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      const raw = json.choices?.[0]?.message?.content ?? '';
      const parsed = parseSubtextJson(raw);

      if (parsed.whoToWhom || parsed.registerShift || parsed.whyItStings) {
        await ctx.runMutation(internal.internal.putCachedTranslation, {
          cacheKey,
          translation: JSON.stringify(parsed),
          model,
          targetLang,
        });
      }

      return {
        whoToWhom: parsed.whoToWhom,
        registerShift: parsed.registerShift,
        whyItStings: parsed.whyItStings,
        ...(parsed.literalVsActual ? { literalVsActual: parsed.literalVsActual } : {}),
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
        message: err instanceof Error ? err.message : 'Subtext analysis request failed.',
      });
    }
  },
});

export const generateMonolingualGloss = action({
  args: {
    word: v.string(),
    reading: v.optional(v.string()),
    sentence: v.string(),
    knownSample: v.optional(v.array(v.string())),
    knownCount: v.optional(v.number()),
  },
  handler: async (ctx, args): Promise<GenerateMonolingualGlossResult> => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) {
      throw new ConvexError({
        code: 'UNAUTHORIZED',
        message: 'Sign in to use KotoStream Cloud i+0 Monolingual Glosses.',
      });
    }

    const cleanedWord = args.word.trim().slice(0, MAX_TARGET_WORD_CHARS);
    const cleanedSentence = args.sentence.trim();
    if (!cleanedWord || !cleanedSentence) {
      return {
        word: cleanedWord,
        glossJp: '',
        providerUsed: 'none',
        model: '',
        cached: false,
      };
    }
    if (cleanedSentence.length > MAX_SENTENCE_CHARS) {
      throw new ConvexError({
        code: 'INVALID_INPUT',
        message: `Sentence exceeds maximum length of ${MAX_SENTENCE_CHARS} characters.`,
      });
    }

    const reading = args.reading?.trim().slice(0, MAX_TARGET_WORD_CHARS) || undefined;
    const knownSample = (args.knownSample ?? [])
      .map((w) => w.trim().slice(0, MAX_TARGET_WORD_CHARS))
      .filter(Boolean)
      .slice(0, 40);
    const knownCount =
      args.knownCount !== undefined && Number.isFinite(args.knownCount) && args.knownCount >= 0
        ? Math.floor(args.knownCount)
        : undefined;
    const knownBand = getKnownVocabBand(knownCount);
    const model = resolveConfiguredTranslationModel(process.env.TRANSLATION_MODEL);

    // 1. Check shared translationCache FIRST using `mono:v1:` key BEFORE burning quota
    const cacheKey = await computeMonolingualCacheKey({
      word: cleanedWord,
      reading,
      sentence: cleanedSentence,
      model,
      knownCount,
    });

    const cachedDoc = await ctx.runQuery(internal.internal.getCachedTranslation, { cacheKey });
    if (cachedDoc) {
      const parsedCached = parseMonolingualGlossJson(cachedDoc.translation);
      if (parsedCached.glossJp) {
        await ctx.runMutation(internal.internal.touchCachedTranslation, { id: cachedDoc._id });
        return {
          word: cleanedWord,
          glossJp: parsedCached.glossJp,
          ...(parsedCached.exampleJp ? { exampleJp: parsedCached.exampleJp } : {}),
          knownBand,
          providerUsed: 'kotostream_cloud',
          model: cachedDoc.model,
          cached: true,
        };
      }
    }

    // 2. Cache miss: enforce rate limit + monthly quota
    const quota = await ctx.runMutation(internal.internal.consumeTranslationQuota, {
      tokenIdentifier: identity.tokenIdentifier,
      email: identity.email,
      name: identity.name,
    });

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
        temperature: 0.25,
        max_tokens: 260,
        messages: [
          { role: 'system', content: buildMonolingualSystemPrompt(knownCount) },
          {
            role: 'user',
            content: buildMonolingualUserPrompt({
              word: cleanedWord,
              reading,
              sentence: cleanedSentence,
              knownSample,
              knownCount,
            }),
          },
        ],
      };

      if (model.includes('gemini-2.5-flash')) {
        payload.reasoning = { effort: 'none' };
      }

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
        throw new Error(`OpenRouter monolingual gloss error (${res.status}): ${errBody.slice(0, 200)}`);
      }

      const json = (await res.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      const raw = json.choices?.[0]?.message?.content ?? '';
      const parsed = parseMonolingualGlossJson(raw);

      if (parsed.glossJp) {
        await ctx.runMutation(internal.internal.putCachedTranslation, {
          cacheKey,
          translation: JSON.stringify(parsed),
          model,
          targetLang: 'ja',
        });
      }

      return {
        word: cleanedWord,
        glossJp: parsed.glossJp,
        ...(parsed.exampleJp ? { exampleJp: parsed.exampleJp } : {}),
        knownBand,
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
        message: err instanceof Error ? err.message : 'Monolingual gloss request failed.',
      });
    }
  },
});

export const analyzeSceneOcr = action({
  args: {
    screenshotDataUrl: v.string(),
    language: v.optional(targetLanguageValidator),
    showTitle: v.optional(v.string()),
  },
  handler: async (ctx, args): Promise<AnalyzeSceneOcrResult> => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) {
      throw new ConvexError({
        code: 'UNAUTHORIZED',
        message: 'Sign in to use KotoStream Cloud PixelRuby Scene OCR.',
      });
    }

    const safeScreenshot = sanitizeScreenshotDataUrl(args.screenshotDataUrl);
    if (!safeScreenshot) {
      throw new ConvexError({
        code: 'INVALID_INPUT',
        message: 'A valid screenshot image data URL (webp/jpeg/png under 600KB) is required for Scene OCR.',
      });
    }

    const language = args.language ?? 'ja';
    const showTitle = args.showTitle?.trim().slice(0, MAX_SHOW_TITLE_CHARS) || undefined;
    const model = resolveConfiguredTranslationModel(process.env.TRANSLATION_MODEL);

    // 1. Check shared translationCache FIRST using `ocr:v1:` key BEFORE burning quota
    const cacheKey = await computeSceneOcrCacheKey({
      screenshotDataUrl: safeScreenshot,
      language,
      model,
    });

    const cachedDoc = await ctx.runQuery(internal.internal.getCachedTranslation, { cacheKey });
    if (cachedDoc) {
      const regions = parseSceneOcrJson(cachedDoc.translation);
      await ctx.runMutation(internal.internal.touchCachedTranslation, { id: cachedDoc._id });
      return {
        regions,
        providerUsed: 'kotostream_cloud',
        model: cachedDoc.model,
        cached: true,
      };
    }

    // 2. Cache miss: enforce rate limit + monthly quota
    const quota = await ctx.runMutation(internal.internal.consumeTranslationQuota, {
      tokenIdentifier: identity.tokenIdentifier,
      email: identity.email,
      name: identity.name,
    });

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
        temperature: 0.1,
        max_tokens: 1200,
        messages: [
          { role: 'system', content: buildSceneOcrSystemPrompt(language) },
          {
            role: 'user',
            content: buildSceneOcrUserMessageContent(safeScreenshot, language, showTitle),
          },
        ],
      };

      if (model.includes('gemini-2.5-flash')) {
        payload.reasoning = { effort: 'none' };
      }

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
        throw new Error(`OpenRouter Scene OCR error (${res.status}): ${errBody.slice(0, 200)}`);
      }

      const json = (await res.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      const raw = json.choices?.[0]?.message?.content ?? '';
      const regions = parseSceneOcrJson(raw);

      await ctx.runMutation(internal.internal.putCachedTranslation, {
        cacheKey,
        translation: JSON.stringify({ regions }),
        model,
        targetLang: language,
      });

      return {
        regions,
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
        message: err instanceof Error ? err.message : 'Scene OCR request failed.',
      });
    }
  },
});
