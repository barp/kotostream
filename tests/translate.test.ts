import { afterEach, describe, expect, it, vi } from 'vitest';
import { getFunctionName, type FunctionReference } from 'convex/server';
import { DEFAULT_SETTINGS, type AppSettings } from '../src/types';
import * as convexAuth from '../src/core/convex-auth';
import {
  analyzeSubtext,
  buildTranslationUserPrompt,
  cleanLlmTranslation,
  parseGoogleTranslateResponse,
  parseSubtextJson,
} from '../src/background/translate';
import {
  analyzeSubtext as convexAnalyzeSubtext,
  translateSentence as convexTranslateSentence,
} from '../convex/translate';
import { computeSubtextCacheKey, MAX_SUBTEXT_SCREENSHOT_CHARS } from '../convex/lib/aiHelpers';

afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.OPENROUTER_API_KEY;
  delete process.env.TRANSLATION_MODEL;
});

function makeOpenRouterSettings(overrides?: Partial<AppSettings['stt']>): AppSettings {
  return {
    ...DEFAULT_SETTINGS,
    stt: {
      ...DEFAULT_SETTINGS.stt,
      provider: 'openrouter',
      apiKey: 'sk-or-test-key',
      ...overrides,
    },
    anki: {
      ...DEFAULT_SETTINGS.anki,
      translationProvider: 'openrouter',
      translationModel: 'openai/gpt-4.1-mini',
      translationTargetLang: 'en',
    },
  };
}

describe('parseGoogleTranslateResponse', () => {
  it('concatenates multi-segment Google Translate responses', () => {
    const mockPayload = [
      [
        ['Yesterday night, ', '昨日の夜、', null, null, 1],
        ['I was watching an interesting movie with a friend.', '友達と一緒に面白い映画を見ていたんだ。', null, null, 1],
      ],
      null,
      'ja',
    ];
    expect(parseGoogleTranslateResponse(mockPayload)).toBe(
      'Yesterday night, I was watching an interesting movie with a friend.'
    );
  });

  it('returns empty string for malformed payloads', () => {
    expect(parseGoogleTranslateResponse(null)).toBe('');
    expect(parseGoogleTranslateResponse({})).toBe('');
  });
});

describe('context-aware OpenRouter translation helpers', () => {
  it('builds a structured prompt with show title, surrounding dialogue, and target word', () => {
    const prompt = buildTranslationUserPrompt('そんなわけないじゃん。', {
      showTitle: 'とある暗部の少女共棲',
      contextBefore: ['本当にあいつがやったのか？', '証拠ならある。'],
      contextAfter: ['じゃあ説明してみろよ。'],
      targetWord: 'わけない',
    });
    expect(prompt).toContain('Show: とある暗部の少女共棲');
    expect(prompt).toContain('- 本当にあいつがやったのか？');
    expect(prompt).toContain('Target line to translate:\nそんなわけないじゃん。');
    expect(prompt).toContain('- じゃあ説明してみろよ。');
    expect(prompt).toContain('Target vocabulary word: わけない');
  });

  it('strips accidental labels and wrapping quotes from LLM output', () => {
    expect(cleanLlmTranslation('Translation: "There\'s no way that\'s true."')).toBe(
      "There's no way that's true."
    );
    expect(cleanLlmTranslation('「No way!」')).toBe('No way!');
  });
});

describe('parseSubtextJson', () => {
  it('parses clean JSON with all fields', () => {
    const raw = JSON.stringify({
      whoToWhom: 'Subordinate to superior in a tense confrontation.',
      registerShift: 'Abrupt drop from desu/masu to blunt plain form (だ).',
      whyItStings: 'Dropping keigo signals the speaker no longer respects the boss.',
      literalVsActual: 'Literal: "That is wrong." -> Actual: "You are completely out of line."',
    });

    expect(parseSubtextJson(raw)).toEqual({
      whoToWhom: 'Subordinate to superior in a tense confrontation.',
      registerShift: 'Abrupt drop from desu/masu to blunt plain form (だ).',
      whyItStings: 'Dropping keigo signals the speaker no longer respects the boss.',
      literalVsActual: 'Literal: "That is wrong." -> Actual: "You are completely out of line."',
    });
  });

  it('parses markdown-fenced and prose-wrapped JSON', () => {
    const fenced = [
      '```json',
      '{',
      '  "whoToWhom": "Rival to protagonist",',
      '  "registerShift": "Mocking hyper-polite keigo (〜でございます)",',
      '  "whyItStings": "Sarcastic deference highlights the rival\'s condescension."',
      '}',
      '```',
    ].join('\n');

    expect(parseSubtextJson(fenced)).toEqual({
      whoToWhom: 'Rival to protagonist',
      registerShift: 'Mocking hyper-polite keigo (〜でございます)',
      whyItStings: "Sarcastic deference highlights the rival's condescension.",
    });

    const wrapped =
      'Here is the subtext analysis:\n{"whoToWhom":"Friend to friend","registerShift":"Softened with ね","whyItStings":"Gentle reproach rather than direct anger."}\nHope that helps!';
    expect(parseSubtextJson(wrapped)).toEqual({
      whoToWhom: 'Friend to friend',
      registerShift: 'Softened with ね',
      whyItStings: 'Gentle reproach rather than direct anger.',
    });
  });

  it('handles malformed or plain-text fallback without throwing', () => {
    const labeled = [
      'Who to whom: Older sister to younger brother',
      'Register shift: Cold polite です instead of usual casual speech',
      'Why it stings: Sudden formality puts emotional distance between them.',
    ].join('\n');

    expect(parseSubtextJson(labeled)).toEqual({
      whoToWhom: 'Older sister to younger brother',
      registerShift: 'Cold polite です instead of usual casual speech',
      whyItStings: 'Sudden formality puts emotional distance between them.',
    });

    const malformed = '{ "whoToWhom": "truncated json... she drops keigo coldly';
    const fallback = parseSubtextJson(malformed);
    expect(fallback.whoToWhom).toBeTruthy();
    expect(fallback.registerShift).toBeTruthy();
    expect(fallback.whyItStings).toContain('drops keigo coldly');

    expect(parseSubtextJson('   ')).toEqual({
      whoToWhom: '',
      registerShift: '',
      whyItStings: '',
    });
  });
});

describe('analyzeSubtext (background client)', () => {
  it('sends multimodal OpenRouter payload when screenshotDataUrl is provided', async () => {
    vi.spyOn(convexAuth, 'getStoredConvexAuth').mockResolvedValue(null);

    const sampleScreenshot = 'data:image/webp;base64,UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=';
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  whoToWhom: 'Childhood friend to protagonist',
                  registerShift: 'Harsh plain imperative',
                  whyItStings: 'Betrays panic masked as anger.',
                  literalVsActual: 'Literal: "Go away." -> Actual: "Don\'t get hurt because of me."',
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );

    const res = await analyzeSubtext('あっち行けよ！', makeOpenRouterSettings(), {
      showTitle: 'Test Anime',
      contextBefore: ['大丈夫か？'],
      contextAfter: ['……わかったよ。'],
      targetWord: '行け',
      screenshotDataUrl: sampleScreenshot,
    });

    expect(res).toMatchObject({
      whoToWhom: 'Childhood friend to protagonist',
      registerShift: 'Harsh plain imperative',
      whyItStings: 'Betrays panic masked as anger.',
      literalVsActual: 'Literal: "Go away." -> Actual: "Don\'t get hurt because of me."',
      providerUsed: 'openrouter',
      model: 'openai/gpt-4.1-mini',
      cached: false,
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [, init] = fetchMock.mock.calls[0];
    const body = JSON.parse(String(init?.body)) as {
      messages: Array<{ role: string; content: unknown }>;
    };
    expect(Array.isArray(body.messages[1].content)).toBe(true);
    const parts = body.messages[1].content as Array<Record<string, unknown>>;
    expect(parts[0].type).toBe('text');
    expect(String(parts[0].text)).toContain('Show: Test Anime');
    expect(String(parts[0].text)).toContain('あっち行けよ！');
    expect(parts[1]).toEqual({
      type: 'image_url',
      image_url: { url: sampleScreenshot },
    });
  });

  it('sends text-only payload when no screenshot is provided and retries text-only if model rejects image_url', async () => {
    vi.spyOn(convexAuth, 'getStoredConvexAuth').mockResolvedValue(null);

    const sampleScreenshot = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/';
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('image_url not supported', { status: 400 }))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    whoToWhom: 'Senior to junior',
                    registerShift: 'Casual teasing particle じゃん',
                    whyItStings: 'Light mockery that undercuts the junior\'s excuse.',
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      );

    const res = await analyzeSubtext('嘘つけよ。', makeOpenRouterSettings(), {
      screenshotDataUrl: sampleScreenshot,
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const firstBody = JSON.parse(String(fetchMock.mock.calls[0][1]?.body)) as {
      messages: Array<{ content: unknown }>;
    };
    const secondBody = JSON.parse(String(fetchMock.mock.calls[1][1]?.body)) as {
      messages: Array<{ content: unknown }>;
    };
    expect(Array.isArray(firstBody.messages[1].content)).toBe(true);
    expect(typeof secondBody.messages[1].content).toBe('string');
    expect(res.providerUsed).toBe('openrouter');
    expect(res.whoToWhom).toBe('Senior to junior');
  });

  it('prefers KotoStream Cloud Convex action when signed in', async () => {
    vi.spyOn(convexAuth, 'getStoredConvexAuth').mockResolvedValue({
      sessionToken: 'session-tok',
      jwt: 'jwt-tok',
    });
    const actionMock = vi.fn().mockResolvedValue({
      whoToWhom: 'Master to apprentice',
      registerShift: 'Dry polite form',
      whyItStings: 'Calm disappointment cuts sharper than shouting.',
      providerUsed: 'kotostream_cloud',
      model: 'openai/gpt-4.1-mini',
      cached: true,
    });
    vi.spyOn(convexAuth, 'getAuthenticatedConvexHttpClient').mockResolvedValue({
      action: actionMock,
    } as unknown as Awaited<ReturnType<typeof convexAuth.getAuthenticatedConvexHttpClient>>);

    const fetchMock = vi.spyOn(globalThis, 'fetch');

    const res = await analyzeSubtext('それでいいんですか？', makeOpenRouterSettings(), {
      showTitle: 'Frieren',
    });

    expect(actionMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(res).toEqual({
      whoToWhom: 'Master to apprentice',
      registerShift: 'Dry polite form',
      whyItStings: 'Calm disappointment cuts sharper than shouting.',
      providerUsed: 'kotostream_cloud',
      model: 'openai/gpt-4.1-mini',
      cached: true,
    });
  });
});

describe('Convex cache-before-quota behavior', () => {
  type ActionHandler<TArgs, TResult> = (ctx: unknown, args: TArgs) => Promise<TResult>;

  const translateHandler = (
    convexTranslateSentence as unknown as {
      _handler: ActionHandler<
        {
          sentence: string;
          targetLang?: string;
          targetWord?: string;
          contextBefore?: string[];
          contextAfter?: string[];
          showTitle?: string;
        },
        {
          translation: string;
          providerUsed: string;
          model: string;
          cached: boolean;
          remaining: number;
        }
      >;
    }
  )._handler;

  const subtextHandler = (
    convexAnalyzeSubtext as unknown as {
      _handler: ActionHandler<
        {
          sentence: string;
          targetWord?: string;
          contextBefore?: string[];
          contextAfter?: string[];
          showTitle?: string;
          screenshotDataUrl?: string;
          targetLang?: string;
        },
        {
          whoToWhom: string;
          registerShift: string;
          whyItStings: string;
          literalVsActual?: string;
          providerUsed: string;
          model: string;
          cached: boolean;
          remaining?: number;
        }
      >;
    }
  )._handler;

  it('translateSentence returns cached hit WITHOUT calling consumeTranslationQuota', async () => {
    const calls: string[] = [];
    const mockCtx = {
      auth: {
        getUserIdentity: vi.fn().mockResolvedValue({
          tokenIdentifier: 'user|123',
          email: 'test@example.com',
          name: 'Test User',
        }),
      },
      runQuery: vi.fn(async (ref: FunctionReference<'query'>) => {
        const name = getFunctionName(ref);
        calls.push(`query:${name}`);
        if (name === 'internal:getCachedTranslation') {
          return {
            _id: 'cache_doc_1',
            translation: 'Cached translation.',
            model: 'openai/gpt-4.1-mini',
          };
        }
        if (name === 'account:getMe') {
          return {
            usage: { translationsRemaining: 42 },
          };
        }
        return null;
      }),
      runMutation: vi.fn(async (ref: FunctionReference<'mutation'>) => {
        const name = getFunctionName(ref);
        calls.push(`mutation:${name}`);
        return null;
      }),
    };

    const fetchMock = vi.spyOn(globalThis, 'fetch');

    const result = await translateHandler(mockCtx, {
      sentence: 'それは本当ですか？',
      targetLang: 'en',
    });

    expect(result).toEqual({
      translation: 'Cached translation.',
      providerUsed: 'kotostream_cloud',
      model: 'openai/gpt-4.1-mini',
      cached: true,
      remaining: 42,
    });
    expect(calls).toContain('query:internal:getCachedTranslation');
    expect(calls).toContain('mutation:internal:touchCachedTranslation');
    expect(calls).not.toContain('mutation:internal:consumeTranslationQuota');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('translateSentence checks cache strictly BEFORE consuming quota on a cache miss', async () => {
    process.env.OPENROUTER_API_KEY = 'sk-or-server-key';
    const calls: string[] = [];

    const mockCtx = {
      auth: {
        getUserIdentity: vi.fn().mockResolvedValue({
          tokenIdentifier: 'user|123',
          email: 'test@example.com',
          name: 'Test User',
        }),
      },
      runQuery: vi.fn(async (ref: FunctionReference<'query'>) => {
        const name = getFunctionName(ref);
        calls.push(`query:${name}`);
        return null; // cache miss
      }),
      runMutation: vi.fn(async (ref: FunctionReference<'mutation'>) => {
        const name = getFunctionName(ref);
        calls.push(`mutation:${name}`);
        if (name === 'internal:consumeTranslationQuota') {
          return {
            userId: 'user_doc_1',
            effectivePlan: 'free',
            periodKey: '2026-12',
            remaining: 49,
          };
        }
        return null;
      }),
    };

    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          choices: [{ message: { content: 'Is that really true?' } }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );

    const result = await translateHandler(mockCtx, {
      sentence: 'それは本当ですか？',
      targetLang: 'en',
    });

    expect(result).toEqual({
      translation: 'Is that really true?',
      providerUsed: 'kotostream_cloud',
      model: 'openai/gpt-4.1-mini',
      cached: false,
      remaining: 49,
    });
    expect(calls.indexOf('query:internal:getCachedTranslation')).toBe(0);
    expect(calls.indexOf('mutation:internal:consumeTranslationQuota')).toBe(1);
    expect(calls).toContain('mutation:internal:putCachedTranslation');
  });

  it('analyzeSubtext checks subtext:v1 cache BEFORE quota, uses multimodal payload, and strips invalid/oversized screenshots', async () => {
    process.env.OPENROUTER_API_KEY = 'sk-or-server-key';

    // 1. Cache HIT does not consume quota
    const hitCalls: string[] = [];
    let capturedCacheKey = '';
    const hitCtx = {
      auth: {
        getUserIdentity: vi.fn().mockResolvedValue({ tokenIdentifier: 'user|subtext' }),
      },
      runQuery: vi.fn(async (ref: FunctionReference<'query'>, args: Record<string, unknown>) => {
        const name = getFunctionName(ref);
        hitCalls.push(`query:${name}`);
        if (name === 'internal:getCachedTranslation') {
          capturedCacheKey = String(args.cacheKey ?? '');
          return {
            _id: 'subtext_cache_1',
            translation: JSON.stringify({
              whoToWhom: 'Detective to suspect',
              registerShift: 'Sudden polite ですか',
              whyItStings: 'Signals the trap just snapped shut.',
            }),
            model: 'openai/gpt-4.1-mini',
          };
        }
        return null;
      }),
      runMutation: vi.fn(async (ref: FunctionReference<'mutation'>) => {
        hitCalls.push(`mutation:${getFunctionName(ref)}`);
        return null;
      }),
    };

    const hitRes = await subtextHandler(hitCtx, {
      sentence: '本当ですか？',
      targetLang: 'en',
    });

    expect(capturedCacheKey.startsWith('subtext:v1:')).toBe(true);
    expect(hitRes).toEqual({
      whoToWhom: 'Detective to suspect',
      registerShift: 'Sudden polite ですか',
      whyItStings: 'Signals the trap just snapped shut.',
      providerUsed: 'kotostream_cloud',
      model: 'openai/gpt-4.1-mini',
      cached: true,
    });
    expect(hitCalls).not.toContain('mutation:internal:consumeTranslationQuota');

    // 2. Cache MISS with oversized screenshot safely strips image and calls text-only OpenRouter
    const missCalls: string[] = [];
    const missCtx = {
      auth: {
        getUserIdentity: vi.fn().mockResolvedValue({ tokenIdentifier: 'user|subtext' }),
      },
      runQuery: vi.fn(async (ref: FunctionReference<'query'>) => {
        missCalls.push(`query:${getFunctionName(ref)}`);
        return null;
      }),
      runMutation: vi.fn(async (ref: FunctionReference<'mutation'>) => {
        const name = getFunctionName(ref);
        missCalls.push(`mutation:${name}`);
        if (name === 'internal:consumeTranslationQuota') {
          return { userId: 'u1', effectivePlan: 'pro', periodKey: '2026-12', remaining: 4999 };
        }
        return null;
      }),
    };

    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content:
                  '```json\n{"whoToWhom":"Peer to peer","registerShift":"Blunt じゃん","whyItStings":"Calls out hypocrisy directly."}\n```',
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );

    const oversizedScreenshot = `data:image/webp;base64,${'A'.repeat(MAX_SUBTEXT_SCREENSHOT_CHARS + 50)}`;
    const missRes = await subtextHandler(missCtx, {
      sentence: '言ったじゃん。',
      screenshotDataUrl: oversizedScreenshot,
    });

    expect(missCalls.indexOf('query:internal:getCachedTranslation')).toBe(0);
    expect(missCalls.indexOf('mutation:internal:consumeTranslationQuota')).toBe(1);
    expect(missCalls).toContain('mutation:internal:putCachedTranslation');
    expect(missRes).toMatchObject({
      whoToWhom: 'Peer to peer',
      registerShift: 'Blunt じゃん',
      whyItStings: 'Calls out hypocrisy directly.',
      providerUsed: 'kotostream_cloud',
      cached: false,
      remaining: 4999,
    });

    const sentPayload = JSON.parse(String(fetchMock.mock.calls[0][1]?.body)) as {
      messages: Array<{ content: unknown }>;
    };
    // Oversized screenshot was stripped so content falls back to plain string prompt
    expect(typeof sentPayload.messages[1].content).toBe('string');

    // Verify subtext cache key varies with valid screenshot fingerprint
    const kNoImg = await computeSubtextCacheKey({
      sentence: '言ったじゃん。',
      targetLang: 'en',
      model: 'openai/gpt-4.1-mini',
      ctx: {},
    });
    const kWithImg = await computeSubtextCacheKey({
      sentence: '言ったじゃん。',
      targetLang: 'en',
      model: 'openai/gpt-4.1-mini',
      ctx: {},
      screenshotDataUrl: 'data:image/webp;base64,UklGRh4AAABXRUJQ',
    });
    expect(kNoImg.startsWith('subtext:v1:')).toBe(true);
    expect(kWithImg.startsWith('subtext:v1:')).toBe(true);
    expect(kNoImg).not.toBe(kWithImg);
  });
});
