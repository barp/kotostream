import type {
  AppSettings,
  MonolingualGloss,
  SceneOcrResult,
  SubtextAnalysis,
  TargetLanguage,
} from '../types';
import { api } from '../../convex/_generated/api';
import {
  buildMonolingualSystemPrompt,
  buildMonolingualUserPrompt,
  buildSceneOcrSystemPrompt,
  buildSceneOcrUserMessageContent,
  buildSubtextSystemPrompt,
  buildSubtextUserMessageContent,
  getKnownVocabBand,
  parseMonolingualGlossJson,
  parseSceneOcrJson,
  parseSubtextJson,
  sanitizeScreenshotDataUrl,
} from '../../convex/lib/aiHelpers';
import { getAuthenticatedConvexHttpClient, getStoredConvexAuth } from '../core/convex-auth';

export { parseMonolingualGlossJson, parseSceneOcrJson, parseSubtextJson };

export interface TranslationResult {
  translation: string;
  providerUsed: string;
}

export interface TranslationContext {
  targetWord?: string;
  contextBefore?: string[];
  contextAfter?: string[];
  showTitle?: string;
}

export interface SubtextContext extends TranslationContext {
  screenshotDataUrl?: string;
}

export interface MonolingualGlossParams {
  word: string;
  reading?: string;
  sentence: string;
  knownSample?: string[];
  knownCount?: number;
}

export interface SceneOcrParams {
  screenshotDataUrl: string;
  language?: TargetLanguage;
  showTitle?: string;
}

/**
 * Translates a mined Japanese sentence into the target language (default: English).
 * Uses OpenRouter LLM with surrounding episode dialogue context when configured,
 * falling back cleanly to free Google Translate if no API key is set or the request fails.
 */
export async function translateJapaneseSentence(
  sentence: string,
  settings: AppSettings,
  targetWordOrContext?: string | TranslationContext
): Promise<TranslationResult> {
  const cleaned = sentence.trim();
  if (!cleaned) return { translation: '', providerUsed: 'none' };

  const provider = settings.anki.translationProvider;
  const targetLang = settings.anki.translationTargetLang || 'en';
  const ctx: TranslationContext =
    typeof targetWordOrContext === 'string'
      ? { targetWord: targetWordOrContext }
      : (targetWordOrContext ?? {});

  if (provider === 'off') {
    return { translation: '', providerUsed: 'off' };
  }

  // Prefer Convex backend whenever the user is signed in
  const convexClient = await getAuthenticatedConvexHttpClient();
  if (convexClient) {
    try {
      const res = await convexClient.action(api.translate.translateSentence, {
        sentence: cleaned,
        targetLang,
        targetWord: ctx.targetWord,
        contextBefore: ctx.contextBefore,
        contextAfter: ctx.contextAfter,
        showTitle: ctx.showTitle,
      });
      if (res.translation) {
        return { translation: res.translation, providerUsed: 'convex' };
      }
    } catch {
      // Fall through to BYOK OpenRouter or Google Translate
    }
  }

  if (provider === 'openrouter' && settings.stt.apiKey.trim()) {
    try {
      const text = await translateWithOpenRouter(
        settings.stt.apiKey.trim(),
        cleaned,
        targetLang,
        settings.anki.translationModel || 'openai/gpt-4.1-mini',
        ctx
      );
      if (text) return { translation: text, providerUsed: 'openrouter' };
    } catch {
      // Fall back to Google Translate free endpoint
    }
  }

  const googleText = await translateWithGoogleFree(cleaned, targetLang);
  return { translation: googleText, providerUsed: 'google_free' };
}

export function buildTranslationUserPrompt(sentence: string, ctx: TranslationContext): string {
  const parts: string[] = [];
  if (ctx.showTitle?.trim()) {
    parts.push(`Show: ${ctx.showTitle.trim()}`);
  }
  const before = (ctx.contextBefore ?? []).map((l) => l.trim()).filter(Boolean).slice(-3);
  if (before.length > 0) {
    parts.push(`Previous dialogue (context only, do not translate):\n${before.map((l) => `- ${l}`).join('\n')}`);
  }
  parts.push(`Target line to translate:\n${sentence}`);
  const after = (ctx.contextAfter ?? []).map((l) => l.trim()).filter(Boolean).slice(0, 1);
  if (after.length > 0) {
    parts.push(`Next dialogue (context only, do not translate):\n${after.map((l) => `- ${l}`).join('\n')}`);
  }
  if (ctx.targetWord?.trim()) {
    parts.push(`Target vocabulary word: ${ctx.targetWord.trim()}`);
  }
  return parts.join('\n\n');
}

export function cleanLlmTranslation(raw: string): string {
  let text = raw.trim();
  // Strip accidental label prefixes like "Translation:"
  text = text.replace(/^(?:translation|english|output)\s*:\s*/i, '').trim();
  // Strip accidental wrapping quotes
  if (
    (text.startsWith('"') && text.endsWith('"')) ||
    (text.startsWith('“') && text.endsWith('”')) ||
    (text.startsWith('「') && text.endsWith('」'))
  ) {
    text = text.slice(1, -1).trim();
  }
  return text;
}

export function parseGoogleTranslateResponse(data: unknown): string {
  if (!Array.isArray(data) || !Array.isArray(data[0])) return '';
  return (data[0] as unknown[])
    .map((segment) => (Array.isArray(segment) && typeof segment[0] === 'string' ? segment[0] : ''))
    .join('')
    .trim();
}

async function translateWithGoogleFree(sentence: string, targetLang: string): Promise<string> {
  const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=ja&tl=${encodeURIComponent(
    targetLang
  )}&dt=t&q=${encodeURIComponent(sentence)}`;
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`Translation HTTP error: ${res.status}`);
  }
  const data: unknown = await res.json();
  return parseGoogleTranslateResponse(data);
}

async function translateWithOpenRouter(
  apiKey: string,
  sentence: string,
  targetLang: string,
  model: string,
  ctx: TranslationContext
): Promise<string> {
  const payload: Record<string, unknown> = {
    model: model.trim() || 'openai/gpt-4.1-mini',
    temperature: 0.2,
    max_tokens: 260,
    messages: [
      {
        role: 'system',
        content: [
          `You are an expert Japanese-to-${targetLang} anime and media subtitle translator.`,
          `Translate ONLY the "Target line to translate" into natural, idiomatic ${targetLang} that matches the speaker's tone and scene.`,
          `- Use the surrounding dialogue context (if provided) to accurately infer omitted Japanese subjects, pronouns, objects, and nuance.`,
          `- Never include or translate the surrounding context lines in your output.`,
          `- Preserve colloquial speech, slang, idioms, and the exact contextual sense of any target vocabulary word rather than translating literally.`,
          `- Output ONLY the final translation text—no quotes, no explanations, no romaji, and no prefixes.`,
        ].join('\n'),
      },
      { role: 'user', content: buildTranslationUserPrompt(sentence, ctx) },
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
      'X-Title': 'KotoStream',
    },
    body: JSON.stringify(payload),
  });

  if (!res.ok) {
    throw new Error(`OpenRouter translation error: ${res.status}`);
  }
  const json = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
  return cleanLlmTranslation(json.choices?.[0]?.message?.content ?? '');
}

/**
 * Analyzes the pragmatic subtext, speaker/listener dynamics, and register shifts
 * of a Japanese line using surrounding dialogue and an optional video frame.
 * Prefers KotoStream Cloud (Convex `translate:analyzeSubtext`) when signed in,
 * falling back cleanly to direct BYOK OpenRouter when an API key is configured.
 */
export async function analyzeSubtext(
  sentence: string,
  settings: AppSettings,
  ctx: SubtextContext = {}
): Promise<SubtextAnalysis> {
  const cleaned = sentence.trim();
  if (!cleaned) {
    return { whoToWhom: '', registerShift: '', whyItStings: '', providerUsed: 'none' };
  }

  const targetLang = settings.anki.translationTargetLang || 'en';
  const safeScreenshot = sanitizeScreenshotDataUrl(ctx.screenshotDataUrl);
  const openRouterApiKey = settings.stt.apiKey.trim();

  // 1. Prefer KotoStream Cloud Convex action whenever signed in
  const storedAuth = await getStoredConvexAuth();
  if (storedAuth?.sessionToken) {
    const convexClient = await getAuthenticatedConvexHttpClient();
    if (convexClient) {
      try {
        const res = await convexClient.action(api.translate.analyzeSubtext, {
          sentence: cleaned,
          targetLang,
          targetWord: ctx.targetWord,
          contextBefore: ctx.contextBefore,
          contextAfter: ctx.contextAfter,
          showTitle: ctx.showTitle,
          screenshotDataUrl: safeScreenshot,
        });
        if (res && (res.whoToWhom || res.registerShift || res.whyItStings)) {
          return {
            whoToWhom: res.whoToWhom,
            registerShift: res.registerShift,
            whyItStings: res.whyItStings,
            ...(res.literalVsActual ? { literalVsActual: res.literalVsActual } : {}),
            providerUsed: res.providerUsed || 'kotostream_cloud',
            model: res.model,
            cached: res.cached,
          };
        }
      } catch (err) {
        if (!openRouterApiKey) {
          throw err;
        }
        // Fall through to BYOK OpenRouter when the user has their own API key configured
      }
    }
  }

  // 2. Fall back to direct OpenRouter multimodal call when user has their own OpenRouter key
  if (settings.stt.provider === 'openrouter' && openRouterApiKey) {
    const model = settings.anki.translationModel?.trim() || 'openai/gpt-4.1-mini';
    return analyzeSubtextWithOpenRouter(openRouterApiKey, cleaned, targetLang, model, ctx, safeScreenshot);
  }

  throw new Error('Sign in to KotoStream Cloud or configure an OpenRouter API key in Settings to use Subtext Lens.');
}

async function analyzeSubtextWithOpenRouter(
  apiKey: string,
  sentence: string,
  targetLang: string,
  model: string,
  ctx: TranslationContext,
  screenshotDataUrl?: string
): Promise<SubtextAnalysis> {
  const resolvedModel = model.trim() || 'openai/gpt-4.1-mini';

  const sendRequest = async (screenshot?: string): Promise<Response> => {
    const payload: Record<string, unknown> = {
      model: resolvedModel,
      temperature: 0.3,
      max_tokens: 420,
      messages: [
        { role: 'system', content: buildSubtextSystemPrompt(targetLang) },
        { role: 'user', content: buildSubtextUserMessageContent(sentence, ctx, screenshot) },
      ],
    };

    if (resolvedModel.includes('gemini-2.5-flash')) {
      payload.reasoning = { effort: 'none' };
    }

    return fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        'X-Title': 'KotoStream',
      },
      body: JSON.stringify(payload),
    });
  };

  let res = await sendRequest(screenshotDataUrl);

  // If the chosen BYOK model does not accept image_url content, retry once text-only
  if (!res.ok && screenshotDataUrl && (res.status === 400 || res.status === 404 || res.status === 422)) {
    res = await sendRequest(undefined);
  }

  if (!res.ok) {
    throw new Error(`OpenRouter subtext error: ${res.status}`);
  }

  const json = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
  const raw = json.choices?.[0]?.message?.content ?? '';
  const parsed = parseSubtextJson(raw);

  return {
    whoToWhom: parsed.whoToWhom,
    registerShift: parsed.registerShift,
    whyItStings: parsed.whyItStings,
    ...(parsed.literalVsActual ? { literalVsActual: parsed.literalVsActual } : {}),
    providerUsed: 'openrouter',
    model: resolvedModel,
    cached: false,
  };
}

/**
 * Generates an i+0 Japanese-only monolingual gloss tailored to the learner's known vocabulary.
 * Prefers KotoStream Cloud (`translate:generateMonolingualGloss`) when signed in,
 * falling back cleanly to direct BYOK OpenRouter when an API key is configured.
 */
export async function generateMonolingualGloss(
  params: MonolingualGlossParams,
  settings: AppSettings
): Promise<MonolingualGloss> {
  const cleanedWord = params.word.trim();
  const cleanedSentence = params.sentence.trim();
  if (!cleanedWord || !cleanedSentence) {
    return { word: cleanedWord, glossJp: '', providerUsed: 'none' };
  }

  const openRouterApiKey = settings.stt.apiKey.trim();

  // 1. Prefer KotoStream Cloud Convex action whenever signed in
  const storedAuth = await getStoredConvexAuth();
  if (storedAuth?.sessionToken) {
    const convexClient = await getAuthenticatedConvexHttpClient();
    if (convexClient) {
      try {
        const res = await convexClient.action(api.translate.generateMonolingualGloss, {
          word: cleanedWord,
          reading: params.reading?.trim() || undefined,
          sentence: cleanedSentence,
          knownSample: params.knownSample,
          knownCount: params.knownCount,
        });
        if (res?.glossJp) {
          return {
            word: res.word || cleanedWord,
            glossJp: res.glossJp,
            ...(res.exampleJp ? { exampleJp: res.exampleJp } : {}),
            ...(res.knownBand ? { knownBand: res.knownBand } : {}),
            providerUsed: res.providerUsed || 'kotostream_cloud',
            model: res.model,
            cached: res.cached,
          };
        }
      } catch (err) {
        if (!openRouterApiKey) {
          throw err;
        }
        // Fall through to BYOK OpenRouter when the user has their own API key configured
      }
    }
  }

  // 2. Fall back to direct BYOK OpenRouter call
  if (settings.stt.provider === 'openrouter' && openRouterApiKey) {
    const model = settings.anki.translationModel?.trim() || 'openai/gpt-4.1-mini';
    return generateMonolingualGlossWithOpenRouter(openRouterApiKey, model, {
      ...params,
      word: cleanedWord,
      sentence: cleanedSentence,
    });
  }

  throw new Error(
    'Sign in to KotoStream Cloud or configure an OpenRouter API key in Settings to use i+0 Monolingual Glosses.'
  );
}

async function generateMonolingualGlossWithOpenRouter(
  apiKey: string,
  model: string,
  params: MonolingualGlossParams
): Promise<MonolingualGloss> {
  const resolvedModel = model.trim() || 'openai/gpt-4.1-mini';
  const payload: Record<string, unknown> = {
    model: resolvedModel,
    temperature: 0.25,
    max_tokens: 260,
    messages: [
      { role: 'system', content: buildMonolingualSystemPrompt(params.knownCount) },
      { role: 'user', content: buildMonolingualUserPrompt(params) },
    ],
  };

  if (resolvedModel.includes('gemini-2.5-flash')) {
    payload.reasoning = { effort: 'none' };
  }

  const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
      'X-Title': 'KotoStream',
    },
    body: JSON.stringify(payload),
  });

  if (!res.ok) {
    throw new Error(`OpenRouter monolingual gloss error: ${res.status}`);
  }

  const json = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
  const raw = json.choices?.[0]?.message?.content ?? '';
  const parsed = parseMonolingualGlossJson(raw);

  return {
    word: params.word,
    glossJp: parsed.glossJp,
    ...(parsed.exampleJp ? { exampleJp: parsed.exampleJp } : {}),
    knownBand: getKnownVocabBand(params.knownCount),
    providerUsed: 'openrouter',
    model: resolvedModel,
    cached: false,
  };
}

/**
 * Runs PixelRuby Scene OCR on a paused video frame to locate burned-in signs,
 * phone screens, telops, and manga bubbles with normalized 0..1000 bounding boxes.
 * Prefers KotoStream Cloud (`translate:analyzeSceneOcr`) when signed in,
 * falling back cleanly to direct BYOK OpenRouter multimodal when an API key is configured.
 */
export async function analyzeSceneOcr(
  params: SceneOcrParams,
  settings: AppSettings
): Promise<SceneOcrResult> {
  const safeScreenshot = sanitizeScreenshotDataUrl(params.screenshotDataUrl);
  if (!safeScreenshot) {
    throw new Error('A valid screenshot image data URL (webp/jpeg/png under 600KB) is required for Scene OCR.');
  }

  const language: TargetLanguage = params.language ?? settings.targetLanguage ?? 'ja';
  const showTitle = params.showTitle?.trim() || undefined;
  const openRouterApiKey = settings.stt.apiKey.trim();

  // 1. Prefer KotoStream Cloud Convex action whenever signed in
  const storedAuth = await getStoredConvexAuth();
  if (storedAuth?.sessionToken) {
    const convexClient = await getAuthenticatedConvexHttpClient();
    if (convexClient) {
      try {
        const res = await convexClient.action(api.translate.analyzeSceneOcr, {
          screenshotDataUrl: safeScreenshot,
          language,
          showTitle,
        });
        if (res && Array.isArray(res.regions)) {
          return {
            regions: res.regions,
            providerUsed: res.providerUsed || 'kotostream_cloud',
            model: res.model,
            cached: res.cached,
          };
        }
      } catch (err) {
        if (!openRouterApiKey) {
          throw err;
        }
        // Fall through to BYOK OpenRouter when user has their own API key configured
      }
    }
  }

  // 2. Fall back to direct BYOK OpenRouter multimodal vision call
  if (settings.stt.provider === 'openrouter' && openRouterApiKey) {
    const model = settings.anki.translationModel?.trim() || 'openai/gpt-4.1-mini';
    return analyzeSceneOcrWithOpenRouter(openRouterApiKey, model, safeScreenshot, language, showTitle);
  }

  throw new Error(
    'Sign in to KotoStream Cloud or configure an OpenRouter API key in Settings to use PixelRuby Scene OCR.'
  );
}

async function analyzeSceneOcrWithOpenRouter(
  apiKey: string,
  model: string,
  screenshotDataUrl: string,
  language: TargetLanguage,
  showTitle?: string
): Promise<SceneOcrResult> {
  const resolvedModel = model.trim() || 'openai/gpt-4.1-mini';
  const payload: Record<string, unknown> = {
    model: resolvedModel,
    temperature: 0.1,
    max_tokens: 1200,
    messages: [
      { role: 'system', content: buildSceneOcrSystemPrompt(language) },
      { role: 'user', content: buildSceneOcrUserMessageContent(screenshotDataUrl, language, showTitle) },
    ],
  };

  if (resolvedModel.includes('gemini-2.5-flash')) {
    payload.reasoning = { effort: 'none' };
  }

  const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
      'X-Title': 'KotoStream',
    },
    body: JSON.stringify(payload),
  });

  if (!res.ok) {
    throw new Error(`OpenRouter Scene OCR error: ${res.status}`);
  }

  const json = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
  const raw = json.choices?.[0]?.message?.content ?? '';
  const regions = parseSceneOcrJson(raw);

  return {
    regions,
    providerUsed: 'openrouter',
    model: resolvedModel,
    cached: false,
  };
}
