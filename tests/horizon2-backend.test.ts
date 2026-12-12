import { afterEach, describe, expect, it, vi } from 'vitest';
import { getFunctionName, type FunctionReference } from 'convex/server';
import { DEFAULT_SETTINGS, type AppSettings } from '../src/types';
import * as convexAuth from '../src/core/convex-auth';
import {
  generateMonolingualGloss,
  parseMonolingualGlossJson,
} from '../src/background/translate';
import {
  buildRssFeedXml,
  formatItunesDuration,
} from '../convex/podcasts';
import {
  buildMonolingualSystemPrompt,
  buildMonolingualUserPrompt,
  computeMonolingualCacheKey,
  getKnownVocabBand,
} from '../convex/lib/aiHelpers';
import { generateMonolingualGloss as convexGenerateMonolingualGloss } from '../convex/translate';
import { getFlashbacksByWord } from '../convex/cards';
import { queryProfiles, upsertProfile } from '../convex/episodeProfiles';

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

describe('KotoFM buildRssFeedXml', () => {
  it('generates valid RSS 2.0 + iTunes XML with escaped attributes, durations, and enclosures', () => {
    const xml = buildRssFeedXml({
      feedTitle: 'Ren & Friends <KotoFM> "Private"',
      feedDescription: "Immersion feed with 'quotes' & <tags>",
      feedUrl: 'https://demo.convex.site/rss/abc123.xml?a=1&b=2',
      episodes: [
        {
          id: 'ep1',
          kind: 'condensed',
          title: 'Ep 1: Attack & Defense <Part 1>',
          showTitle: 'Fate/Zero "Special"',
          durationSec: 125,
          lineCount: 42,
          audioUrl: 'https://storage.convex.cloud/audio/1?token=foo&sig=bar',
          mimeType: 'audio/mpeg',
          bytes: 512000,
          createdAt: Date.UTC(2026, 11, 12, 9, 0, 0),
        },
        {
          id: 'ep2',
          kind: 'anki_booster',
          title: 'Daily Review Booster',
          showTitle: "Anki's Due Cards",
          durationSec: 3665,
          lineCount: 18,
          audioUrl: 'https://storage.convex.cloud/audio/2.wav',
          mimeType: 'audio/wav',
          bytes: 1024000,
          createdAt: Date.UTC(2026, 11, 11, 8, 30, 0),
        },
      ],
    });

    expect(xml).toContain('<?xml version="1.0" encoding="UTF-8"?>');
    expect(xml).toContain('xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd"');
    expect(xml).toContain('<title>Ren &amp; Friends &lt;KotoFM&gt; &quot;Private&quot;</title>');
    expect(xml).toContain('<description>Immersion feed with &apos;quotes&apos; &amp; &lt;tags&gt;</description>');
    expect(xml).toContain('<itunes:block>yes</itunes:block>');

    // Episode 1 escaping & enclosure
    expect(xml).toContain('<title>Ep 1: Attack &amp; Defense &lt;Part 1&gt;</title>');
    expect(xml).toContain(
      '<enclosure url="https://storage.convex.cloud/audio/1?token=foo&amp;sig=bar" length="512000" type="audio/mpeg" />'
    );
    expect(xml).toContain('<itunes:duration>02:05</itunes:duration>');
    expect(xml).toContain('Condensed Episode');

    // Episode 2 (> 1 hour duration + anki_booster kind)
    expect(xml).toContain('<itunes:duration>01:01:05</itunes:duration>');
    expect(xml).toContain('Anki Audio Booster');
    expect(xml).toContain('<enclosure url="https://storage.convex.cloud/audio/2.wav" length="1024000" type="audio/wav" />');
    expect(xml).toContain('Anki&apos;s Due Cards');

    expect(formatItunesDuration(0)).toBe('00:00');
    expect(formatItunesDuration(-10)).toBe('00:00');
    expect(formatItunesDuration(59)).toBe('00:59');
    expect(formatItunesDuration(3600)).toBe('01:00:00');
  });
});

describe('parseMonolingualGlossJson', () => {
  it('parses clean JSON with glossJp and optional exampleJp', () => {
    const raw = JSON.stringify({
      glossJp: 'とても驚いて、ことばが出ないようす。',
      exampleJp: 'そのしらせを聞いて、あぜんとした。',
    });
    expect(parseMonolingualGlossJson(raw)).toEqual({
      glossJp: 'とても驚いて、ことばが出ないようす。',
      exampleJp: 'そのしらせを聞いて、あぜんとした。',
    });

    const glossOnly = JSON.stringify({ glossJp: '急に気持ちが変わること。' });
    expect(parseMonolingualGlossJson(glossOnly)).toEqual({
      glossJp: '急に気持ちが変わること。',
    });
  });

  it('parses markdown-fenced and prose-wrapped JSON', () => {
    const fenced = [
      '```json',
      '{',
      '  "glossJp": "だれかに助けてほしいと強くたのむこと。",',
      '  "exampleJp": "友だちに手伝いをたのんだ。"',
      '}',
      '```',
    ].join('\n');

    expect(parseMonolingualGlossJson(fenced)).toEqual({
      glossJp: 'だれかに助けてほしいと強くたのむこと。',
      exampleJp: '友だちに手伝いをたのんだ。',
    });

    const wrapped = 'こちらが説明です：\n{"glossJp":"ずっと前から知っていること。"}\n参考にしてください。';
    expect(parseMonolingualGlossJson(wrapped)).toEqual({
      glossJp: 'ずっと前から知っていること。',
    });
  });

  it('falls back cleanly on labeled plain text, plain JP text, and empty input without throwing', () => {
    expect(parseMonolingualGlossJson('意味: とても大切にして守ること。\n例文: 家族を大切にする。')).toEqual({
      glossJp: 'とても大切にして守ること。',
      exampleJp: '家族を大切にする。',
    });

    expect(parseMonolingualGlossJson('「急にいなくなってしまうこと。」')).toEqual({
      glossJp: '急にいなくなってしまうこと。',
    });

    expect(parseMonolingualGlossJson('   ')).toEqual({ glossJp: '' });
  });
});

describe('computeMonolingualCacheKey & prompt builders', () => {
  it('computes deterministic mono:v1: cache keys bucketed by known vocabulary band', async () => {
    const k1 = await computeMonolingualCacheKey({
      word: '  覚悟 ',
      reading: 'かくご',
      sentence: ' 覚悟はできている。 ',
      model: 'openai/gpt-4.1-mini',
      knownCount: 800,
    });
    const k2 = await computeMonolingualCacheKey({
      word: '覚悟',
      reading: 'かくご',
      sentence: '覚悟はできている。',
      model: 'openai/gpt-4.1-mini',
      knownCount: 1200, // same band: n4_basic (500..1499)
    });
    const k3 = await computeMonolingualCacheKey({
      word: '覚悟',
      reading: 'かくご',
      sentence: '覚悟はできている。',
      model: 'openai/gpt-4.1-mini',
      knownCount: 4000, // different band: n2_upper
    });

    expect(k1.startsWith('mono:v1:')).toBe(true);
    expect(k1).toBe(k2);
    expect(k1).not.toBe(k3);
    expect(getKnownVocabBand(800)).toBe('n4_basic');
    expect(getKnownVocabBand(4000)).toBe('n2_upper');

    const sysPrompt = buildMonolingualSystemPrompt(800);
    const userPrompt = buildMonolingualUserPrompt({
      word: '覚悟',
      reading: 'かくご',
      sentence: '覚悟はできている。',
      knownSample: ['気持ち', '決める', '準備'],
      knownCount: 800,
    });
    expect(sysPrompt).toContain('N5〜N4');
    expect(userPrompt).toContain('対象語: 覚悟（読み: かくご）');
    expect(userPrompt).toContain('文脈の文: 覚悟はできている。');
    expect(userPrompt).toContain('気持ち、決める、準備');
  });
});

describe('generateMonolingualGloss (background client & Convex action)', () => {
  it('calls BYOK OpenRouter when signed out and parses monolingual JSON', async () => {
    vi.spyOn(convexAuth, 'getStoredConvexAuth').mockResolvedValue(null);

    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  glossJp: 'むずかしいことでも、心を決めてうけいれること。',
                  exampleJp: '試合の前に覚悟を決めた。',
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );

    const res = await generateMonolingualGloss(
      {
        word: '覚悟',
        reading: 'かくご',
        sentence: '覚悟はできている。',
        knownSample: ['心', '決める', '試合'],
        knownCount: 1100,
      },
      makeOpenRouterSettings()
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [, init] = fetchMock.mock.calls[0];
    const body = JSON.parse(String(init?.body)) as {
      model: string;
      messages: Array<{ role: string; content: string }>;
    };
    expect(body.model).toBe('openai/gpt-4.1-mini');
    expect(body.messages[0].role).toBe('system');
    expect(body.messages[1].content).toContain('覚悟');
    expect(body.messages[1].content).toContain('心、決める、試合');

    expect(res).toEqual({
      word: '覚悟',
      glossJp: 'むずかしいことでも、心を決めてうけいれること。',
      exampleJp: '試合の前に覚悟を決めた。',
      knownBand: 'n4_basic',
      providerUsed: 'openrouter',
      model: 'openai/gpt-4.1-mini',
      cached: false,
    });
  });

  it('prefers KotoStream Cloud Convex action when signed in', async () => {
    vi.spyOn(convexAuth, 'getStoredConvexAuth').mockResolvedValue({
      sessionToken: 'session-tok',
      jwt: 'jwt-tok',
    });
    const actionMock = vi.fn().mockResolvedValue({
      word: '覚悟',
      glossJp: '心を決めて準備すること。',
      exampleJp: '覚悟を決める。',
      knownBand: 'n3_intermediate',
      providerUsed: 'kotostream_cloud',
      model: 'openai/gpt-4.1-mini',
      cached: true,
    });
    vi.spyOn(convexAuth, 'getAuthenticatedConvexHttpClient').mockResolvedValue({
      action: actionMock,
    } as unknown as Awaited<ReturnType<typeof convexAuth.getAuthenticatedConvexHttpClient>>);
    const fetchMock = vi.spyOn(globalThis, 'fetch');

    const res = await generateMonolingualGloss(
      {
        word: '覚悟',
        sentence: '覚悟はできている。',
        knownCount: 2000,
      },
      makeOpenRouterSettings()
    );

    expect(actionMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(res).toEqual({
      word: '覚悟',
      glossJp: '心を決めて準備すること。',
      exampleJp: '覚悟を決める。',
      knownBand: 'n3_intermediate',
      providerUsed: 'kotostream_cloud',
      model: 'openai/gpt-4.1-mini',
      cached: true,
    });
  });

  it('Convex generateMonolingualGloss checks mono:v1 cache BEFORE quota on hit and miss', async () => {
    process.env.OPENROUTER_API_KEY = 'sk-or-server-key';

    type ActionHandler = (
      ctx: unknown,
      args: {
        word: string;
        reading?: string;
        sentence: string;
        knownSample?: string[];
        knownCount?: number;
      }
    ) => Promise<{
      word: string;
      glossJp: string;
      exampleJp?: string;
      knownBand?: string;
      providerUsed: string;
      model: string;
      cached: boolean;
      remaining?: number;
    }>;

    const handler = (convexGenerateMonolingualGloss as unknown as { _handler: ActionHandler })._handler;

    // 1. Cache HIT must NOT burn quota
    const hitCalls: string[] = [];
    let capturedCacheKey = '';
    const hitCtx = {
      auth: { getUserIdentity: vi.fn().mockResolvedValue({ tokenIdentifier: 'user|mono' }) },
      runQuery: vi.fn(async (ref: FunctionReference<'query'>, args: Record<string, unknown>) => {
        const name = getFunctionName(ref);
        hitCalls.push(`query:${name}`);
        if (name === 'internal:getCachedTranslation') {
          capturedCacheKey = String(args.cacheKey ?? '');
          return {
            _id: 'mono_cache_1',
            translation: JSON.stringify({ glossJp: '心を強く決めること。' }),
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

    const hitRes = await handler(hitCtx, {
      word: '覚悟',
      sentence: '覚悟はできている。',
      knownCount: 900,
    });

    expect(capturedCacheKey.startsWith('mono:v1:')).toBe(true);
    expect(hitRes).toEqual({
      word: '覚悟',
      glossJp: '心を強く決めること。',
      knownBand: 'n4_basic',
      providerUsed: 'kotostream_cloud',
      model: 'openai/gpt-4.1-mini',
      cached: true,
    });
    expect(hitCalls).not.toContain('mutation:internal:consumeTranslationQuota');

    // 2. Cache MISS checks cache first, consumes quota second, and stores JSON in cache
    const missCalls: string[] = [];
    const missCtx = {
      auth: { getUserIdentity: vi.fn().mockResolvedValue({ tokenIdentifier: 'user|mono' }) },
      runQuery: vi.fn(async (ref: FunctionReference<'query'>) => {
        missCalls.push(`query:${getFunctionName(ref)}`);
        return null;
      }),
      runMutation: vi.fn(async (ref: FunctionReference<'mutation'>) => {
        const name = getFunctionName(ref);
        missCalls.push(`mutation:${name}`);
        if (name === 'internal:consumeTranslationQuota') {
          return { userId: 'u1', effectivePlan: 'pro', periodKey: '2026-12', remaining: 123 };
        }
        return null;
      }),
    };

    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: '```json\n{"glossJp":"どんなことにも負けない気持ち。","exampleJp":"覚悟を見せる。"}\n```',
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );

    const missRes = await handler(missCtx, {
      word: '覚悟',
      sentence: '覚悟はできている。',
      knownCount: 2500,
    });

    expect(missCalls.indexOf('query:internal:getCachedTranslation')).toBe(0);
    expect(missCalls.indexOf('mutation:internal:consumeTranslationQuota')).toBe(1);
    expect(missCalls).toContain('mutation:internal:putCachedTranslation');
    expect(missRes).toEqual({
      word: '覚悟',
      glossJp: 'どんなことにも負けない気持ち。',
      exampleJp: '覚悟を見せる。',
      knownBand: 'n3_intermediate',
      providerUsed: 'kotostream_cloud',
      model: 'openai/gpt-4.1-mini',
      cached: false,
      remaining: 123,
    });
  });
});

describe('Convex getFlashbacksByWord & episodeProfiles guards', () => {
  it('getFlashbacksByWord filters excludeSourceUrl, caps at 5, and resolves signed URLs', async () => {
    type QueryHandler = (
      ctx: unknown,
      args: { word: string; excludeSourceUrl?: string; limit?: number }
    ) => Promise<Array<{ id: string; sourceUrl: string; screenshotUrl?: string; audioUrl?: string }>>;

    const handler = (getFlashbacksByWord as unknown as { _handler: QueryHandler })._handler;

    const mockRows = Array.from({ length: 7 }, (_, i) => ({
      _id: `card_${i}`,
      userId: 'user_1',
      word: '覚悟',
      reading: 'かくご',
      sentence: `文 ${i}`,
      sourceTitle: `Episode ${i}`,
      sourceUrl: i === 0 ? 'https://netflix.com/watch/current' : `https://netflix.com/watch/${i}`,
      screenshotStorageId: `img_${i}`,
      audioStorageId: `aud_${i}`,
      createdAt: 1000 - i,
    }));

    const mockCtx = {
      auth: { getUserIdentity: vi.fn().mockResolvedValue({ tokenIdentifier: 'tok|1' }) },
      db: {
        query: vi.fn((table: string) => {
          if (table === 'users') {
            return {
              withIndex: () => ({ unique: async () => ({ _id: 'user_1' }) }),
            };
          }
          return {
            withIndex: () => ({
              order: () => ({
                take: async () => mockRows,
              }),
            }),
          };
        }),
      },
      storage: {
        getUrl: vi.fn(async (id: string) => `https://signed.convex.cloud/${id}`),
      },
    };

    const res = await handler(mockCtx, {
      word: '覚悟',
      excludeSourceUrl: 'https://netflix.com/watch/current',
      limit: 10, // must be capped to 5
    });

    expect(res).toHaveLength(5);
    expect(res.some((r) => r.sourceUrl === 'https://netflix.com/watch/current')).toBe(false);
    expect(res[0].screenshotUrl).toBe('https://signed.convex.cloud/img_1');
    expect(res[0].audioUrl).toBe('https://signed.convex.cloud/aud_1');
  });

  it('upsertProfile enforces payload size caps and queryProfiles deduplicates by mediaKey', async () => {
    type UpsertHandler = (ctx: unknown, args: Record<string, unknown>) => Promise<unknown>;
    type QueryHandler = (
      ctx: unknown,
      args: { mediaKeys?: string[]; titleNorms?: string[] }
    ) => Promise<Array<{ mediaKey: string }>>;

    const upsertHandler = (upsertProfile as unknown as { _handler: UpsertHandler })._handler;
    const queryHandler = (queryProfiles as unknown as { _handler: QueryHandler })._handler;

    const authedCtx = {
      auth: { getUserIdentity: vi.fn().mockResolvedValue({ tokenIdentifier: 'tok|1' }) },
      db: {},
    };

    await expect(
      upsertHandler(authedCtx, {
        mediaKey: 'nf:123',
        title: 'Frieren Ep 1',
        titleNorm: 'frieren ep 1',
        platform: 'netflix',
        totalWords: 100,
        cueCount: 10,
        lemmasJson: 'x'.repeat(120_001),
        cueLemmaListsJson: '[]',
      })
    ).rejects.toThrow();

    const sharedDoc = {
      mediaKey: 'nf:123',
      title: 'Frieren Ep 1',
      titleNorm: 'frieren ep 1',
      platform: 'netflix',
      totalWords: 100,
      cueCount: 10,
      lemmasJson: '{"覚悟":2}',
      cueLemmaListsJson: '[["覚悟"]]',
      updatedAt: 12345,
    };

    const queryCtx = {
      db: {
        query: vi.fn(() => ({
          withIndex: () => ({
            take: async () => [sharedDoc],
          }),
        })),
      },
    };

    const results = await queryHandler(queryCtx, {
      mediaKeys: ['nf:123'],
      titleNorms: ['frieren ep 1'],
    });
    expect(results).toHaveLength(1);
    expect(results[0].mediaKey).toBe('nf:123');
  });
});
