import { beforeEach, describe, expect, it } from 'vitest';
import { computeRenderedVideoRect, type RectBox } from '../src/content/screenshot';
import {
  idbGetKotoMeshTranscript,
  idbPutKotoMeshTranscript,
  resetMemoryIdbForTests,
} from '../src/core/idb-store';
import {
  deserializeKotoMeshCues,
  isEligibleForKotoMesh,
  lookupKotoMeshTranscript,
  publishKotoMeshTranscript,
  reportKotoMeshOffset,
  serializeKotoMeshCues,
} from '../src/core/kotomesh';
import {
  computeBoxIoU,
  projectNormalizedBoxToRect,
  projectSceneOcrRegions,
} from '../src/core/pixel-ruby';
import type { KotoMeshTranscript, PixelRubyRegion, SubtitleLine } from '../src/types';

describe('PixelRuby geometry & inverse-rect projection', () => {
  it('computes accurate Box IoU across identical, overlapping, and disjoint boxes', () => {
    const a: RectBox = { left: 100, top: 100, width: 100, height: 100 };
    const b: RectBox = { left: 100, top: 100, width: 100, height: 100 };
    const partial: RectBox = { left: 150, top: 100, width: 100, height: 100 };
    const disjoint: RectBox = { left: 300, top: 300, width: 50, height: 50 };

    expect(computeBoxIoU(a, b)).toBeCloseTo(1, 6);
    // Intersection = 50*100 = 5000, Union = 10000 + 10000 - 5000 = 15000 => 1/3
    expect(computeBoxIoU(a, partial)).toBeCloseTo(1 / 3, 6);
    expect(computeBoxIoU(a, disjoint)).toBe(0);
    expect(computeBoxIoU({ left: 0, top: 0, width: 0, height: 50 }, a)).toBe(0);
  });

  it('projects normalized 0..1000 [ymin, xmin, ymax, xmax] boxes accurately into targetRect', () => {
    const targetRect: RectBox = { left: 120, top: 80, width: 1000, height: 500 };
    const box = projectNormalizedBoxToRect([200, 100, 400, 600], targetRect);

    expect(box.left).toBeCloseTo(220, 4);
    expect(box.top).toBeCloseTo(180, 4);
    expect(box.width).toBeCloseTo(500, 4);
    expect(box.height).toBeCloseTo(100, 4);
  });

  it('clamps out-of-range boxes inside targetRect and enforces >= 18px minimum clickable size', () => {
    const targetRect: RectBox = { left: 50, top: 40, width: 600, height: 400 };

    // Tiny box near bottom-right corner (raw size ~3px x 2px) must expand to 18x18 and stay inside targetRect
    const tinyCorner = projectNormalizedBoxToRect([995, 995, 1000, 1000], targetRect);
    expect(tinyCorner.width).toBeGreaterThanOrEqual(18);
    expect(tinyCorner.height).toBeGreaterThanOrEqual(18);
    expect(tinyCorner.left).toBeGreaterThanOrEqual(targetRect.left);
    expect(tinyCorner.top).toBeGreaterThanOrEqual(targetRect.top);
    expect(tinyCorner.left + tinyCorner.width).toBeLessThanOrEqual(targetRect.left + targetRect.width);
    expect(tinyCorner.top + tinyCorner.height).toBeLessThanOrEqual(targetRect.top + targetRect.height);

    // Out-of-bounds coordinates (<0 or >1000) clamp cleanly to targetRect bounds
    const overflow = projectNormalizedBoxToRect([-50, -20, 1200, 1100], targetRect);
    expect(overflow).toEqual(targetRect);

    // Target smaller than 18px respects targetRect size without overflowing
    const tinyTarget: RectBox = { left: 10, top: 10, width: 12, height: 10 };
    const clampedTiny = projectNormalizedBoxToRect([200, 200, 300, 300], tinyTarget);
    expect(clampedTiny).toEqual(tinyTarget);
  });

  it('projects regions onto a 16:9 video inside an ultrawide container (pillarboxed) and a tall container (letterboxed)', () => {
    // 16:9 video inside 2560x1080 ultrawide container => rendered video is 1920x1080 with 320px left/right bars
    const ultrawideContainer: RectBox = { left: 100, top: 50, width: 2560, height: 1080 };
    const renderedInUltrawide = computeRenderedVideoRect(ultrawideContainer, 1920, 1080, 'contain');
    expect(renderedInUltrawide.left).toBeCloseTo(420, 2);
    expect(renderedInUltrawide.width).toBeCloseTo(1920, 2);

    const regions: PixelRubyRegion[] = [
      { text: '渋谷駅', reading: 'しぶやえき', bbox: [100, 500, 150, 700] },
    ];

    const projectedUltrawide = projectSceneOcrRegions(regions, renderedInUltrawide, ultrawideContainer);
    expect(projectedUltrawide).toHaveLength(1);
    // Relative to containerRect: bar offset 320 + 0.5 * 1920 = 1280
    expect(projectedUltrawide[0].left).toBeCloseTo(320 + 960, 2);
    expect(projectedUltrawide[0].top).toBeCloseTo(108, 2);
    expect(projectedUltrawide[0].width).toBeCloseTo(384, 2);
    expect(projectedUltrawide[0].height).toBeCloseTo(54, 2);
    expect(projectedUltrawide[0].isVertical).toBe(false);
    expect(projectedUltrawide[0].fontSizePx).toBe(32); // 54 * 0.72 = 38.88 -> clamped to 32

    // 16:9 video inside 1440x1080 tall container => letterboxed with 135px top/bottom bars, rendered 1440x810
    const tallContainer: RectBox = { left: 20, top: 40, width: 1440, height: 1080 };
    const renderedLetterboxed = computeRenderedVideoRect(tallContainer, 1920, 1080, 'contain');
    const projectedLetterboxed = projectSceneOcrRegions(regions, renderedLetterboxed, tallContainer);
    expect(projectedLetterboxed).toHaveLength(1);
    expect(projectedLetterboxed[0].left).toBeCloseTo(720, 2);
    expect(projectedLetterboxed[0].top).toBeCloseTo(135 + 81, 2);
    expect(projectedLetterboxed[0].height).toBeCloseTo(40.5, 2);
    expect(projectedLetterboxed[0].fontSizePx).toBe(29); // round(40.5 * 0.72) = 29
  });

  it('projects regions onto a pillarboxed 4:3 video inside a 16:9 container with vertical font scaling and IoU deduplication', () => {
    // 4:3 video (960x720) inside 1280x720 16:9 container => 160px pillarbox bars left & right
    const containerRect: RectBox = { left: 0, top: 0, width: 1280, height: 720 };
    const rendered4x3 = computeRenderedVideoRect(containerRect, 960, 720, 'contain');
    expect(rendered4x3).toEqual({ left: 160, top: 0, width: 960, height: 720 });

    const regions: PixelRubyRegion[] = [
      // Vertical Japanese shop sign: width = 0.025 * 960 = 24px, height = 0.25 * 720 = 180px
      { text: '立入禁止', reading: 'たちいりきんし', bbox: [100, 100, 350, 125], confidence: 0.75 },
      // Heavily overlapping duplicate (IoU > 0.72) with higher confidence should replace the first
      { text: '立入禁止！', reading: 'たちいりきんし', bbox: [102, 100, 348, 125], confidence: 0.96 },
      // Distinct small horizontal sign: width = 120px, height = 18px (clamped min clickable)
      { text: '入口', reading: 'いりぐち', bbox: [700, 500, 720, 625], confidence: 0.9 },
    ];

    const projected = projectSceneOcrRegions(regions, rendered4x3, containerRect);
    expect(projected).toHaveLength(2);

    // First entry should be the deduplicated vertical sign with higher confidence
    const verticalBox = projected[0];
    expect(verticalBox.region.text).toBe('立入禁止！');
    expect(verticalBox.left).toBeCloseTo(160 + 96, 2);
    expect(verticalBox.width).toBeCloseTo(24, 2);
    expect(verticalBox.height).toBeCloseTo(177.12, 2);
    expect(verticalBox.isVertical).toBe(true);
    // Font size scaled to box WIDTH (24 * 0.72 = 17.28 -> 17), NOT box height (177 -> 32)
    expect(verticalBox.fontSizePx).toBe(17);

    // Second entry should be horizontal with readable clamped font size
    const horizontalBox = projected[1];
    expect(horizontalBox.region.text).toBe('入口');
    expect(horizontalBox.isVertical).toBe(false);
    expect(horizontalBox.height).toBe(18);
    expect(horizontalBox.fontSizePx).toBeGreaterThanOrEqual(11);
    expect(horizontalBox.fontSizePx).toBeLessThanOrEqual(32);
    expect(horizontalBox.fontSizePx).toBe(13); // round(18 * 0.72)
  });
});

describe('KotoMesh legal hygiene gate, cue codec & IndexedDB cache', () => {
  beforeEach(() => {
    resetMemoryIdbForTests();
  });

  it('strictly allows only generated AI STT tracks and rejects all platform/third-party sources', () => {
    expect(isEligibleForKotoMesh('netflix:81234567', 'generated')).toBe(true);
    expect(isEligibleForKotoMesh('youtube:dQw4w9WgXcQ', 'generated')).toBe(true);

    // Legal hygiene: NEVER publish DRM / platform / third-party subtitle tracks
    expect(isEligibleForKotoMesh('netflix:81234567', 'netflix')).toBe(false);
    expect(isEligibleForKotoMesh('anime:ep01', 'jimaku')).toBe(false);
    expect(isEligibleForKotoMesh('local:ep01', 'file')).toBe(false);
    expect(isEligibleForKotoMesh('youtube:dQw4w9WgXcQ', 'youtube')).toBe(false);
    expect(isEligibleForKotoMesh('netflix:81234567', 'kotomesh')).toBe(false);

    // Empty or whitespace mediaKey is never eligible
    expect(isEligibleForKotoMesh('', 'generated')).toBe(false);
    expect(isEligibleForKotoMesh('   ', 'generated')).toBe(false);
  });

  it('round-trips SubtitleLine arrays cleanly through compact KotoMesh cue tuples', () => {
    const cues: SubtitleLine[] = [
      {
        id: 'stt-2',
        text: '  それは本当ですか？ ',
        timestampMs: 5400,
        videoTimeSec: 5.4,
        endTimeSec: 8.125,
        source: 'live-stt',
      },
      {
        id: 'stt-interim',
        text: '途中のテキスト',
        timestampMs: 2000,
        videoTimeSec: 2,
        source: 'live-stt',
        isInterim: true,
      },
      {
        id: 'stt-empty',
        text: '   ',
        timestampMs: 3000,
        videoTimeSec: 3,
        source: 'live-stt',
      },
      {
        id: 'stt-1',
        text: 'おはようございます',
        timestampMs: 1250,
        videoTimeSec: 1.25,
        endTimeSec: 3.75,
        source: 'live-stt',
      },
    ];

    const { cuesJson, cueCount } = serializeKotoMeshCues(cues);
    expect(cueCount).toBe(2);
    expect(JSON.parse(cuesJson)).toEqual([
      [1.25, 3.75, 'おはようございます'],
      [5.4, 8.125, 'それは本当ですか？'],
    ]);

    const restored = deserializeKotoMeshCues(cuesJson);
    expect(restored).toHaveLength(2);
    expect(restored[0]).toMatchObject({
      text: 'おはようございます',
      timestampMs: 1250,
      videoTimeSec: 1.25,
      endTimeSec: 3.75,
      source: 'file',
    });
    expect(restored[1]).toMatchObject({
      text: 'それは本当ですか？',
      timestampMs: 5400,
      videoTimeSec: 5.4,
      endTimeSec: 8.125,
      source: 'file',
    });

    // Malformed payloads degrade safely to empty list
    expect(deserializeKotoMeshCues('not-json')).toEqual([]);
    expect(deserializeKotoMeshCues('{}')).toEqual([]);
  });

  it('round-trips KotoMeshTranscript records in IndexedDB (v3 store / memory fallback) scoped by language', async () => {
    const transcriptJa: KotoMeshTranscript = {
      mediaKey: 'prime:B09XYZ1234',
      language: 'ja',
      title: 'Episode 1',
      model: 'openai/whisper-large-v3-turbo',
      durationSec: 1420,
      cues: [
        {
          id: 'c1',
          text: '始めよう',
          timestampMs: 1000,
          videoTimeSec: 1,
          endTimeSec: 3,
          source: 'file',
        },
      ],
      avgOffsetSec: -0.25,
      offsetVoteCount: 4,
      contributorCount: 2,
      hitCount: 12,
      updatedAt: 1700000000000,
    };

    const transcriptKo: KotoMeshTranscript = {
      ...transcriptJa,
      language: 'ko',
      cues: [
        {
          id: 'c1-ko',
          text: '시작하자',
          timestampMs: 1000,
          videoTimeSec: 1,
          endTimeSec: 3,
          source: 'file',
        },
      ],
    };

    await idbPutKotoMeshTranscript(transcriptJa);
    await idbPutKotoMeshTranscript(transcriptKo);

    expect(await idbGetKotoMeshTranscript('prime:B09XYZ1234', 'ja')).toEqual(transcriptJa);
    expect(await idbGetKotoMeshTranscript('prime:B09XYZ1234', 'ko')).toEqual(transcriptKo);
    expect(await idbGetKotoMeshTranscript('prime:B09XYZ1234', 'zh')).toBeNull();

    resetMemoryIdbForTests();
    expect(await idbGetKotoMeshTranscript('prime:B09XYZ1234', 'ja')).toBeNull();
  });

  it('publishes locally, looks up from local cache, and updates local avgOffsetSec via reportKotoMeshOffset', async () => {
    const publishRes = await publishKotoMeshTranscript({
      mediaKey: 'youtube:abc123XYZ',
      language: 'ja',
      title: 'Test Episode',
      model: 'openai/whisper-large-v3-turbo',
      durationSec: 600,
      cues: [
        {
          id: 'q1',
          text: 'よろしくお願いします',
          timestampMs: 2500,
          videoTimeSec: 2.5,
          endTimeSec: 5.0,
          source: 'live-stt',
        },
      ],
    });

    expect(publishRes.cachedLocally).toBe(true);
    expect(publishRes.published).toBe(false); // signed out in test env

    const hit = await lookupKotoMeshTranscript('youtube:abc123XYZ', 'ja');
    expect(hit).not.toBeNull();
    expect(hit?.cues[0].text).toBe('よろしくお願いします');
    expect(hit?.avgOffsetSec).toBe(0);

    expect(await reportKotoMeshOffset('youtube:abc123XYZ', 1.2, 'ja')).toBe(true);
    expect(await reportKotoMeshOffset('youtube:abc123XYZ', 0.4, 'ja')).toBe(true);

    const updated = await idbGetKotoMeshTranscript('youtube:abc123XYZ', 'ja');
    expect(updated?.offsetVoteCount).toBe(2);
    expect(updated?.avgOffsetSec).toBeCloseTo(0.8, 3);
  });
});
