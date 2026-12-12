import { afterEach, describe, expect, it, vi } from 'vitest';
import { getFunctionName, type FunctionReference } from 'convex/server';
import { DEFAULT_SETTINGS, type AppSettings } from '../src/types';
import * as convexAuth from '../src/core/convex-auth';
import {
  analyzeSceneOcr,
  parseSceneOcrJson,
} from '../src/background/translate';
import {
  computeRunningOffsetConsensus,
  deserializeCompactCues,
  lookupTranscript,
  publishTranscript,
  recordHit,
  reportSyncOffset,
  serializeCompactCues,
} from '../convex/kotomesh';
import {
  buildSceneOcrSystemPrompt,
  buildSceneOcrUserMessageContent,
  computeSceneOcrCacheKey,
} from '../convex/lib/aiHelpers';
import { analyzeSceneOcr as convexAnalyzeSceneOcr } from '../convex/translate';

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

describe('KotoMesh compact cue serialization & deserialization', () => {
  it('encodes [startSec, endSec, text] tuples rounded to 2 decimals, skips empty text, and caps at 2500 cues', () => {
    const serialized = serializeCompactCues([
      { videoTimeSec: 1.2345, endTimeSec: 3.6789, text: '  こんにちは  ' },
      { videoTimeSec: 4.0, endTimeSec: 5.0, text: '   ' },
      { videoTimeSec: 5.5, endTimeSec: 4.2, text: '逆転エンド' },
      { text: '時間省略' },
    ]);

    expect(serialized.cueCount).toBe(3);
    expect(JSON.parse(serialized.cuesJson)).toEqual([
      [1.23, 3.68, 'こんにちは'],
      [5.5, 5.5, '逆転エンド'],
      [0, 0, '時間省略'],
    ]);

    expect(deserializeCompactCues(serialized.cuesJson)).toEqual([
      { startSec: 1.23, endSec: 3.68, text: 'こんにちは' },
      { startSec: 5.5, endSec: 5.5, text: '逆転エンド' },
      { startSec: 0, endSec: 0, text: '時間省略' },
    ]);

    // Caps at 2500 cues
    const oversized = Array.from({ length: 2600 }, (_, i) => ({
      videoTimeSec: i,
      endTimeSec: i + 1,
      text: `Line ${i}`,
    }));
    const capped = serializeCompactCues(oversized);
    expect(capped.cueCount).toBe(2500);
    expect(deserializeCompactCues(capped.cuesJson)).toHaveLength(2500);
  });

  it('safely validates bounds and drops malformed entries during deserialization without throwing', () => {
    expect(deserializeCompactCues('not valid json')).toEqual([]);
    expect(deserializeCompactCues('{"not":"an array"}')).toEqual([]);

    const mixed = JSON.stringify([
      [1.5, 3.25, '有効な字幕'],
      [-2, 1, 'negative start'],
      [1, -5, 'negative end'],
      [10, 12, '   '],
      ['bad', 12, 'non-numeric start'],
      [10, 12, 12345],
      [999_999, 1_000_000, 'way out of bounds'],
      [20.129, 25.001, '  有効その2 '],
    ]);

    expect(deserializeCompactCues(mixed)).toEqual([
      { startSec: 1.5, endSec: 3.25, text: '有効な字幕' },
      { startSec: 20.13, endSec: 25, text: '有効その2' },
    ]);
  });
});

describe('KotoMesh computeRunningOffsetConsensus', () => {
  it('computes standard running consensus average and clamps to [-30, 30]', () => {
    expect(computeRunningOffsetConsensus(0, 0, 1.234)).toEqual({
      avgOffsetSec: 1.23,
      offsetVoteCount: 1,
    });

    expect(computeRunningOffsetConsensus(1.0, 1, 2.0)).toEqual({
      avgOffsetSec: 1.5,
      offsetVoteCount: 2,
    });

    expect(computeRunningOffsetConsensus(1.5, 2, 1.5)).toEqual({
      avgOffsetSec: 1.5,
      offsetVoteCount: 3,
    });

    // Clamping extremes
    expect(computeRunningOffsetConsensus(0, 0, 99)).toEqual({
      avgOffsetSec: 30,
      offsetVoteCount: 1,
    });
    expect(computeRunningOffsetConsensus(0, 0, -45)).toEqual({
      avgOffsetSec: -30,
      offsetVoteCount: 1,
    });
  });

  it('dampens outlier weight to 0.25 when prevCount >= 3 and |nextOffset - prevAvg| > 4.0', () => {
    // Normal inlier vote at prevCount = 4 (|2.0 - 1.0| = 1.0 <= 4.0) -> full weight 1
    expect(computeRunningOffsetConsensus(1.0, 4, 2.0)).toEqual({
      avgOffsetSec: 1.2,
      offsetVoteCount: 5,
    });

    // Outlier vote at prevCount = 4 (|10.0 - 1.0| = 9.0 > 4.0) -> weight 0.25
    // (1.0 * 4 + 10.0 * 0.25) / 4.25 = 6.5 / 4.25 = 1.5294... -> 1.53
    expect(computeRunningOffsetConsensus(1.0, 4, 10.0)).toEqual({
      avgOffsetSec: 1.53,
      offsetVoteCount: 5,
    });

    // Before prevCount reaches 3, large delta is NOT dampened
    // (1.0 * 2 + 10.0 * 1) / 3 = 4.0
    expect(computeRunningOffsetConsensus(1.0, 2, 10.0)).toEqual({
      avgOffsetSec: 4,
      offsetVoteCount: 3,
    });
  });
});

describe('Convex kotomesh queries & mutations', () => {
  type Handler<TArgs, TRes> = (ctx: unknown, args: TArgs) => Promise<TRes>;

  const lookupHandler = (lookupTranscript as unknown as { _handler: Handler<Record<string, unknown>, unknown> })._handler;
  const publishHandler = (publishTranscript as unknown as { _handler: Handler<Record<string, unknown>, unknown> })._handler;
  const recordHitHandler = (recordHit as unknown as { _handler: Handler<Record<string, unknown>, unknown> })._handler;
  const reportOffsetHandler = (reportSyncOffset as unknown as { _handler: Handler<Record<string, unknown>, unknown> })._handler;

  it('publishTranscript validates auth, size, cue count, inserts ai_stt, and respects 0.9 replacement threshold', async () => {
    const unauthedCtx = {
      auth: { getUserIdentity: vi.fn().mockResolvedValue(null) },
      db: {},
    };
    const validPack = serializeCompactCues([
      { videoTimeSec: 1, endTimeSec: 2, text: '一' },
      { videoTimeSec: 3, endTimeSec: 4, text: '二' },
      { videoTimeSec: 5, endTimeSec: 6, text: '三' },
    ]);

    await expect(
      publishHandler(unauthedCtx, {
        mediaKey: 'yt:abc',
        title: 'Test Video',
        model: 'openai/whisper-large-v3-turbo',
        durationSec: 120,
        cuesJson: validPack.cuesJson,
        cueCount: validPack.cueCount,
      })
    ).rejects.toThrow();

    // Rejects cuesJson > 450_000 chars
    const authedInsert = vi.fn().mockResolvedValue('ct_1');
    const authedPatch = vi.fn().mockResolvedValue(null);
    const makeCtx = (existingDoc: Record<string, unknown> | null) => ({
      auth: { getUserIdentity: vi.fn().mockResolvedValue({ tokenIdentifier: 'user|mesh' }) },
      db: {
        query: vi.fn(() => ({
          withIndex: () => ({ unique: async () => existingDoc }),
        })),
        insert: authedInsert,
        patch: authedPatch,
      },
    });

    await expect(
      publishHandler(makeCtx(null), {
        mediaKey: 'yt:abc',
        title: 'Test Video',
        model: 'whisper',
        durationSec: 120,
        cuesJson: 'x'.repeat(450_001),
        cueCount: 10,
      })
    ).rejects.toThrow();

    // Rejects < 3 valid cues
    await expect(
      publishHandler(makeCtx(null), {
        mediaKey: 'yt:abc',
        title: 'Test Video',
        model: 'whisper',
        durationSec: 120,
        cuesJson: JSON.stringify([[1, 2, 'only one']]),
        cueCount: 1,
      })
    ).rejects.toThrow();

    // Insert new document with source: 'ai_stt'
    await publishHandler(makeCtx(null), {
      mediaKey: 'yt:abc',
      language: 'ja',
      title: 'Test Video',
      model: 'openai/whisper-large-v3-turbo',
      durationSec: 120,
      cuesJson: validPack.cuesJson,
      cueCount: validPack.cueCount,
    });
    expect(authedInsert).toHaveBeenCalledWith(
      'communityTranscripts',
      expect.objectContaining({
        mediaKey: 'yt:abc',
        language: 'ja',
        source: 'ai_stt',
        cueCount: 3,
        contributorCount: 1,
        hitCount: 0,
      })
    );

    // Existing doc with 100 cues: new submission with 50 cues (< 90) does NOT replace cuesJson, only increments contributorCount
    const existingDoc = {
      _id: 'ct_1',
      mediaKey: 'yt:abc',
      language: 'ja',
      cueCount: 100,
      cuesJson: '[[0,1,"old"]]',
      contributorCount: 2,
      hitCount: 5,
      avgOffsetSec: 0,
      offsetVoteCount: 0,
    };
    await publishHandler(makeCtx(existingDoc), {
      mediaKey: 'yt:abc',
      title: 'Shorter Partial',
      model: 'whisper',
      durationSec: 60,
      cuesJson: validPack.cuesJson,
      cueCount: 50,
    });
    expect(authedPatch).toHaveBeenLastCalledWith(
      'ct_1',
      expect.objectContaining({ contributorCount: 3 })
    );
    const firstPatchFields = authedPatch.mock.calls[0][1] as Record<string, unknown>;
    expect(firstPatchFields).not.toHaveProperty('cuesJson');

    // New submission with 90 cues (>= 100 * 0.9) DOES replace cuesJson
    await publishHandler(makeCtx(existingDoc), {
      mediaKey: 'yt:abc',
      title: 'Full Updated',
      model: 'whisper-v3',
      durationSec: 125,
      cuesJson: validPack.cuesJson,
      cueCount: 90,
    });
    expect(authedPatch).toHaveBeenLastCalledWith(
      'ct_1',
      expect.objectContaining({
        cuesJson: validPack.cuesJson,
        cueCount: 90,
        contributorCount: 3,
      })
    );
  });

  it('lookupTranscript, recordHit, and reportSyncOffset operate via by_media_key_lang index', async () => {
    const doc = {
      _id: 'ct_9',
      mediaKey: 'nf:999',
      language: 'ko',
      title: 'Drama Ep 1',
      model: 'openai/whisper-large-v3-turbo',
      source: 'ai_stt',
      durationSec: 1800,
      cueCount: 400,
      cuesJson: '[[1,2,"안녕"]]',
      avgOffsetSec: 1.0,
      offsetVoteCount: 4,
      contributorCount: 2,
      hitCount: 10,
      createdAt: 1000,
      updatedAt: 2000,
    };
    const patchMock = vi.fn().mockResolvedValue(null);
    const ctx = {
      auth: { getUserIdentity: vi.fn().mockResolvedValue({ tokenIdentifier: 'user|mesh' }) },
      db: {
        query: vi.fn(() => ({
          withIndex: () => ({ unique: async () => doc }),
        })),
        patch: patchMock,
      },
    };

    const lookedUp = await lookupHandler(ctx, { mediaKey: 'nf:999', language: 'ko' });
    expect(lookedUp).toEqual({
      mediaKey: 'nf:999',
      language: 'ko',
      title: 'Drama Ep 1',
      model: 'openai/whisper-large-v3-turbo',
      durationSec: 1800,
      cueCount: 400,
      cuesJson: '[[1,2,"안녕"]]',
      avgOffsetSec: 1.0,
      offsetVoteCount: 4,
      contributorCount: 2,
      hitCount: 10,
      updatedAt: 2000,
    });

    const hitRes = await recordHitHandler(ctx, { mediaKey: 'nf:999', language: 'ko' });
    expect(hitRes).toEqual({ updated: true, hitCount: 11 });
    expect(patchMock).toHaveBeenCalledWith('ct_9', { hitCount: 11 });

    // Rejects |offsetSec| > 30
    await expect(
      reportOffsetHandler(ctx, { mediaKey: 'nf:999', language: 'ko', offsetSec: 31 })
    ).rejects.toThrow();

    // Outlier offset vote gets dampened via computeRunningOffsetConsensus
    const offsetRes = await reportOffsetHandler(ctx, {
      mediaKey: 'nf:999',
      language: 'ko',
      offsetSec: 10.0,
    });
    expect(offsetRes).toEqual({ updated: true, avgOffsetSec: 1.53, offsetVoteCount: 5 });
    expect(patchMock).toHaveBeenLastCalledWith(
      'ct_9',
      expect.objectContaining({ avgOffsetSec: 1.53, offsetVoteCount: 5 })
    );
  });
});

describe('PixelRuby Scene OCR helpers (parseSceneOcrJson & computeSceneOcrCacheKey)', () => {
  it('parses clean JSON, fenced JSON, clamps coordinates, rejects degenerate boxes, and infers vertical orientation', () => {
    const clean = JSON.stringify({
      regions: [
        {
          text: '営業中',
          reading: 'えいぎょうちゅう',
          bbox: [100, 200, 180, 420],
          vertical: false,
          confidence: 0.95,
        },
        {
          // Out-of-range coordinates get clamped to [0, 1000]; vertical omitted -> tall box with >=2 chars => true
          text: '立入禁止',
          bbox: [-20, 800, 1050, 880],
        },
        {
          // Single-char tall box -> vertical inferred false (text.length < 2)
          text: '駅',
          bbox: [100, 100, 300, 150],
        },
        {
          // Degenerate height (ymax <= ymin + 4) -> dropped
          text: '薄すぎ',
          bbox: [100, 100, 104, 300],
        },
        {
          // Degenerate width (xmax <= xmin + 4) -> dropped
          text: '細すぎ',
          bbox: [100, 100, 300, 103],
        },
        {
          // Empty text -> dropped
          text: '   ',
          bbox: [100, 100, 200, 200],
        },
      ],
    });

    expect(parseSceneOcrJson(clean)).toEqual([
      {
        text: '営業中',
        reading: 'えいぎょうちゅう',
        bbox: [100, 200, 180, 420],
        vertical: false,
        confidence: 0.95,
      },
      {
        text: '立入禁止',
        bbox: [0, 800, 1000, 880],
        vertical: true,
      },
      {
        text: '駅',
        bbox: [100, 100, 300, 150],
        vertical: false,
      },
    ]);

    // Markdown-fenced JSON
    const fenced = [
      '```json',
      '{"regions":[{"text":"渋谷駅","reading":"しぶやえき","bbox":[50,60,120,240]}]}',
      '```',
    ].join('\n');
    expect(parseSceneOcrJson(fenced)).toEqual([
      {
        text: '渋谷駅',
        reading: 'しぶやえき',
        bbox: [50, 60, 120, 240],
        vertical: false,
      },
    ]);

    // Caps at 40 regions
    const many = JSON.stringify({
      regions: Array.from({ length: 55 }, (_, i) => ({
        text: `文字${i}`,
        bbox: [10, 10, 50, 100],
      })),
    });
    expect(parseSceneOcrJson(many)).toHaveLength(40);

    // Malformed / empty degrades safely
    expect(parseSceneOcrJson('')).toEqual([]);
    expect(parseSceneOcrJson('not json at all')).toEqual([]);
  });

  it('computes deterministic ocr:v1: cache keys sensitive to screenshot, language, and model', async () => {
    const imgA = 'data:image/webp;base64,UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=';
    const imgB = 'data:image/webp;base64,UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/BBB=';

    const k1 = await computeSceneOcrCacheKey({
      screenshotDataUrl: imgA,
      language: 'ja',
      model: 'openai/gpt-4.1-mini',
    });
    const k2 = await computeSceneOcrCacheKey({
      screenshotDataUrl: imgA,
      language: 'ja',
      model: 'openai/gpt-4.1-mini',
    });
    const kDiffImg = await computeSceneOcrCacheKey({
      screenshotDataUrl: imgB,
      language: 'ja',
      model: 'openai/gpt-4.1-mini',
    });
    const kDiffLang = await computeSceneOcrCacheKey({
      screenshotDataUrl: imgA,
      language: 'ko',
      model: 'openai/gpt-4.1-mini',
    });
    const kDiffModel = await computeSceneOcrCacheKey({
      screenshotDataUrl: imgA,
      language: 'ja',
      model: 'google/gemini-2.5-flash',
    });

    expect(k1.startsWith('ocr:v1:')).toBe(true);
    expect(k1).toBe(k2);
    expect(k1).not.toBe(kDiffImg);
    expect(k1).not.toBe(kDiffLang);
    expect(k1).not.toBe(kDiffModel);

    expect(buildSceneOcrSystemPrompt('zh')).toContain('Pinyin');
    const userContent = buildSceneOcrUserMessageContent(imgA, 'ja', 'Bocchi the Rock');
    expect(Array.isArray(userContent)).toBe(true);
  });
});

describe('analyzeSceneOcr (background BYOK client & Convex action)', () => {
  const sampleScreenshot = 'data:image/webp;base64,UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=';

  it('calls BYOK OpenRouter multimodal endpoint when signed out and parses regions', async () => {
    vi.spyOn(convexAuth, 'getStoredConvexAuth').mockResolvedValue(null);

    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: '```json\n{"regions":[{"text":"ラーメン","bbox":[200,300,290,520],"vertical":false},{"text":"準備中","reading":"じゅんびちゅう","bbox":[100,820,460,900]}]}\n```',
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );

    const res = await analyzeSceneOcr(
      {
        screenshotDataUrl: sampleScreenshot,
        language: 'ja',
        showTitle: 'Midnight Diner',
      },
      makeOpenRouterSettings()
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [, init] = fetchMock.mock.calls[0];
    const body = JSON.parse(String(init?.body)) as {
      model: string;
      messages: Array<{ role: string; content: unknown }>;
    };
    expect(body.model).toBe('openai/gpt-4.1-mini');
    expect(Array.isArray(body.messages[1].content)).toBe(true);
    const parts = body.messages[1].content as Array<Record<string, unknown>>;
    expect(parts[0].type).toBe('text');
    expect(String(parts[0].text)).toContain('Midnight Diner');
    expect(parts[1]).toEqual({
      type: 'image_url',
      image_url: { url: sampleScreenshot },
    });

    expect(res).toEqual({
      regions: [
        { text: 'ラーメン', bbox: [200, 300, 290, 520], vertical: false },
        { text: '準備中', reading: 'じゅんびちゅう', bbox: [100, 820, 460, 900], vertical: true },
      ],
      providerUsed: 'openrouter',
      model: 'openai/gpt-4.1-mini',
      cached: false,
    });
  });

  it('Convex analyzeSceneOcr rejects invalid screenshots and checks ocr:v1 cache BEFORE quota', async () => {
    process.env.OPENROUTER_API_KEY = 'sk-or-server-key';

    type ActionHandler = (
      ctx: unknown,
      args: { screenshotDataUrl: string; language?: 'ja' | 'ko' | 'zh'; showTitle?: string }
    ) => Promise<{
      regions: Array<{ text: string; bbox: [number, number, number, number]; vertical?: boolean }>;
      providerUsed: string;
      model: string;
      cached: boolean;
      remaining?: number;
    }>;

    const handler = (convexAnalyzeSceneOcr as unknown as { _handler: ActionHandler })._handler;

    // Invalid screenshot throws ConvexError
    const invalidCtx = {
      auth: { getUserIdentity: vi.fn().mockResolvedValue({ tokenIdentifier: 'user|ocr' }) },
      runQuery: vi.fn(),
      runMutation: vi.fn(),
    };
    await expect(
      handler(invalidCtx, { screenshotDataUrl: 'https://example.com/not-a-data-url.png' })
    ).rejects.toThrow();

    // Cache HIT does NOT burn quota
    const hitCalls: string[] = [];
    let capturedKey = '';
    const hitCtx = {
      auth: { getUserIdentity: vi.fn().mockResolvedValue({ tokenIdentifier: 'user|ocr' }) },
      runQuery: vi.fn(async (ref: FunctionReference<'query'>, args: Record<string, unknown>) => {
        const name = getFunctionName(ref);
        hitCalls.push(`query:${name}`);
        if (name === 'internal:getCachedTranslation') {
          capturedKey = String(args.cacheKey ?? '');
          return {
            _id: 'ocr_cache_1',
            translation: JSON.stringify({
              regions: [{ text: '新宿駅', bbox: [50, 100, 120, 300], vertical: false }],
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

    const hitRes = await handler(hitCtx, { screenshotDataUrl: sampleScreenshot, language: 'ja' });
    expect(capturedKey.startsWith('ocr:v1:')).toBe(true);
    expect(hitRes).toEqual({
      regions: [{ text: '新宿駅', bbox: [50, 100, 120, 300], vertical: false }],
      providerUsed: 'kotostream_cloud',
      model: 'openai/gpt-4.1-mini',
      cached: true,
    });
    expect(hitCalls).not.toContain('mutation:internal:consumeTranslationQuota');

    // Cache MISS checks cache first, consumes quota second, calls OpenRouter, and caches result
    const missCalls: string[] = [];
    const missCtx = {
      auth: { getUserIdentity: vi.fn().mockResolvedValue({ tokenIdentifier: 'user|ocr' }) },
      runQuery: vi.fn(async (ref: FunctionReference<'query'>) => {
        missCalls.push(`query:${getFunctionName(ref)}`);
        return null;
      }),
      runMutation: vi.fn(async (ref: FunctionReference<'mutation'>) => {
        const name = getFunctionName(ref);
        missCalls.push(`mutation:${name}`);
        if (name === 'internal:consumeTranslationQuota') {
          return { userId: 'u1', effectivePlan: 'pro', periodKey: '2026-12', remaining: 77 };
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
                content: JSON.stringify({
                  regions: [{ text: '出口', reading: 'でぐち', bbox: [10, 20, 80, 140], vertical: false }],
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );

    const missRes = await handler(missCtx, { screenshotDataUrl: sampleScreenshot, language: 'ja' });
    expect(missCalls.indexOf('query:internal:getCachedTranslation')).toBe(0);
    expect(missCalls.indexOf('mutation:internal:consumeTranslationQuota')).toBe(1);
    expect(missCalls).toContain('mutation:internal:putCachedTranslation');
    expect(missRes).toEqual({
      regions: [{ text: '出口', reading: 'でぐち', bbox: [10, 20, 80, 140], vertical: false }],
      providerUsed: 'kotostream_cloud',
      model: 'openai/gpt-4.1-mini',
      cached: false,
      remaining: 77,
    });
  });
});
