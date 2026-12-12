import { describe, expect, it } from 'vitest';
import {
  type AcousticSyncCue,
  RmsEnvelopeRing,
  estimateSubtitleOffset,
} from '../src/core/acoustic-sync';
import type { RmsFrameSample } from '../src/types';

/**
 * Deterministic pseudo-random generator (LCG) so tests never flake.
 */
function createRng(seed = 1337): () => number {
  let state = seed >>> 0;
  return () => {
    state = (1664525 * state + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

/**
 * Realistic Japanese dialogue cue sequence (~45s of varied line durations and natural pauses).
 */
const SAMPLE_CUES: AcousticSyncCue[] = [
  { startSec: 10.2, endSec: 12.1 },
  { startSec: 13.8, endSec: 16.4 },
  { startSec: 17.1, endSec: 18.5 },
  { startSec: 21.3, endSec: 24.9 },
  { startSec: 26.0, endSec: 27.6 },
  { startSec: 30.4, endSec: 33.8 },
  { startSec: 36.2, endSec: 38.0 },
  { startSec: 39.5, endSec: 42.7 },
  { startSec: 45.1, endSec: 47.9 },
  { startSec: 49.0, endSec: 51.2 },
];

/**
 * Synthesizes an RMS envelope at ~21.33ms worklet cadence (1024 samples @ 48 kHz) where spoken
 * audio aligns with `[cue.startSec + trueOffsetSec, cue.endSec + trueOffsetSec]`.
 */
function synthesizeRmsSamples(
  cues: AcousticSyncCue[],
  trueOffsetSec: number,
  options?: {
    windowStartSec?: number;
    windowEndSec?: number;
    frameStepSec?: number;
    noiseFloor?: number;
    noiseJitter?: number;
    speechLevel?: number;
    seed?: number;
  }
): RmsFrameSample[] {
  const windowStartSec = options?.windowStartSec ?? 8;
  const windowEndSec = options?.windowEndSec ?? 54;
  const frameStepSec = options?.frameStepSec ?? 1024 / 48000;
  const noiseFloor = options?.noiseFloor ?? 0.002;
  const noiseJitter = options?.noiseJitter ?? 0.001;
  const speechLevel = options?.speechLevel ?? 0.14;
  const rng = createRng(options?.seed ?? 42);

  const samples: RmsFrameSample[] = [];
  for (let t = windowStartSec; t <= windowEndSec; t += frameStepSec) {
    let spoken = 0;
    for (const cue of cues) {
      const s = cue.startSec + trueOffsetSec;
      const e = cue.endSec + trueOffsetSec;
      if (t >= s && t <= e) {
        // Natural syllable-like amplitude modulation inside each spoken cue
        const rel = t - s;
        const syllableMod = 0.65 + 0.35 * Math.abs(Math.sin(rel * 11.5));
        spoken = speechLevel * syllableMod;
        break;
      }
    }

    const noise = Math.max(0, noiseFloor + (rng() - 0.5) * 2 * noiseJitter);
    // Acoustic energies add in quadrature (root-sum-square)
    const rms = Math.sqrt(noise * noise + spoken * spoken);
    samples.push({ videoTimeSec: t, rms });
  }
  return samples;
}

describe('estimateSubtitleOffset acoustic auto-sync', () => {
  it('recovers a positive offset (+2.40s) accurately with high confidence', () => {
    const samples = synthesizeRmsSamples(SAMPLE_CUES, 2.4, { seed: 101 });
    const result = estimateSubtitleOffset(samples, SAMPLE_CUES);

    expect(result).not.toBeNull();
    expect(Math.abs(result!.offsetSec - 2.4)).toBeLessThanOrEqual(0.08);
    expect(result!.confidence).toBeGreaterThan(0.6);
    expect(result!.matchedCues).toBeGreaterThanOrEqual(7);
    expect(result!.samplesUsed).toBe(samples.length);
  });

  it('recovers a negative offset (-1.75s) accurately with high confidence', () => {
    const samples = synthesizeRmsSamples(SAMPLE_CUES, -1.75, { seed: 202 });
    const result = estimateSubtitleOffset(samples, SAMPLE_CUES);

    expect(result).not.toBeNull();
    expect(Math.abs(result!.offsetSec - -1.75)).toBeLessThanOrEqual(0.08);
    expect(result!.confidence).toBeGreaterThan(0.6);
    expect(result!.matchedCues).toBeGreaterThanOrEqual(7);
  });

  it('recovers zero offset (0.00s) accurately within +/- 0.05s', () => {
    const samples = synthesizeRmsSamples(SAMPLE_CUES, 0.0, { seed: 303 });
    const result = estimateSubtitleOffset(samples, SAMPLE_CUES);

    expect(result).not.toBeNull();
    expect(Math.abs(result!.offsetSec)).toBeLessThanOrEqual(0.05);
    expect(result!.confidence).toBeGreaterThan(0.6);
  });

  it('stays accurate under loud constant background music (BGM) and noise floor', () => {
    // High constant BGM (~0.08 RMS with +/- 0.012 fluctuation) + dialogue (~0.14 RMS)
    const samples = synthesizeRmsSamples(SAMPLE_CUES, 3.15, {
      noiseFloor: 0.08,
      noiseJitter: 0.012,
      speechLevel: 0.14,
      seed: 404,
    });
    const result = estimateSubtitleOffset(samples, SAMPLE_CUES);

    expect(result).not.toBeNull();
    expect(Math.abs(result!.offsetSec - 3.15)).toBeLessThanOrEqual(0.08);
    expect(result!.confidence).toBeGreaterThan(0.6);
  });

  it('handles quiet drama audio with low overall RMS cleanly', () => {
    const samples = synthesizeRmsSamples(SAMPLE_CUES, -0.85, {
      noiseFloor: 0.0015,
      noiseJitter: 0.0004,
      speechLevel: 0.018,
      seed: 505,
    });
    const result = estimateSubtitleOffset(samples, SAMPLE_CUES);

    expect(result).not.toBeNull();
    expect(Math.abs(result!.offsetSec - -0.85)).toBeLessThanOrEqual(0.08);
    expect(result!.confidence).toBeGreaterThan(0.6);
  });

  it('returns null on pure silence', () => {
    const samples: RmsFrameSample[] = [];
    for (let t = 10; t <= 40; t += 0.0213) {
      samples.push({ videoTimeSec: t, rms: 0.0002 });
    }
    const result = estimateSubtitleOffset(samples, SAMPLE_CUES);
    expect(result).toBeNull();
  });

  it('returns null on completely flat constant audio (no speech modulation)', () => {
    const samples: RmsFrameSample[] = [];
    for (let t = 10; t <= 40; t += 0.0213) {
      samples.push({ videoTimeSec: t, rms: 0.08 });
    }
    const result = estimateSubtitleOffset(samples, SAMPLE_CUES);
    expect(result).toBeNull();
  });

  it('returns null when fewer than minSamples are available', () => {
    const samples = synthesizeRmsSamples(SAMPLE_CUES, 0, {
      windowStartSec: 10,
      windowEndSec: 11.5,
    });
    expect(samples.length).toBeLessThan(120);
    expect(estimateSubtitleOffset(samples, SAMPLE_CUES)).toBeNull();
  });

  it('produces low confidence when audio has unrelated speech bursts that do not match the cues', () => {
    const rng = createRng(909);
    // Unrelated random bursts
    const unrelatedCues: AcousticSyncCue[] = [
      { startSec: 11.0, endSec: 11.9 },
      { startSec: 15.2, endSec: 16.0 },
      { startSec: 19.7, endSec: 21.1 },
      { startSec: 28.4, endSec: 29.3 },
      { startSec: 34.0, endSec: 35.4 },
      { startSec: 43.2, endSec: 44.5 },
    ];
    const samples = synthesizeRmsSamples(unrelatedCues, 0, {
      noiseFloor: 0.01,
      noiseJitter: 0.004,
      speechLevel: 0.12,
      seed: Math.floor(rng() * 10000),
    });
    const result = estimateSubtitleOffset(samples, SAMPLE_CUES);
    if (result !== null) {
      expect(result.confidence).toBeLessThan(0.5);
    }
  });
});

describe('RmsEnvelopeRing', () => {
  it('wraps around cleanly at capacity and returns chronological samples', () => {
    const ring = new RmsEnvelopeRing(20);
    for (let i = 0; i < 35; i++) {
      ring.push(i * 0.1, 0.01 * (i + 1));
    }

    expect(ring.size).toBe(20);
    const all = ring.getRecent();
    expect(all.length).toBe(20);
    expect(all[0].videoTimeSec).toBeCloseTo(1.5, 6);
    expect(all[all.length - 1].videoTimeSec).toBeCloseTo(3.4, 6);

    for (let i = 1; i < all.length; i++) {
      expect(all[i].videoTimeSec).toBeGreaterThan(all[i - 1].videoTimeSec);
    }
  });

  it('windows samples accurately with getRecent(windowSec)', () => {
    const ring = new RmsEnvelopeRing(100);
    for (let i = 0; i <= 50; i++) {
      ring.push(10 + i * 0.5, 0.05); // t = 10.0 .. 35.0
    }

    const recent10 = ring.getRecent(10);
    expect(recent10.length).toBe(21); // t = 25.0 .. 35.0 inclusive
    expect(recent10[0].videoTimeSec).toBeCloseTo(25.0, 6);
    expect(recent10[recent10.length - 1].videoTimeSec).toBeCloseTo(35.0, 6);

    expect(ring.getRecent(0)).toEqual([]);
    expect(ring.getRecent(-5)).toEqual([]);
  });

  it('drops NaN, Infinity, and negative inputs without corrupting state', () => {
    const ring = new RmsEnvelopeRing(32);
    ring.push(1.0, 0.05);
    ring.push(Number.NaN, 0.05);
    ring.push(1.1, Number.NaN);
    ring.push(Number.POSITIVE_INFINITY, 0.05);
    ring.push(-1.0, 0.05);
    ring.push(1.2, -0.02);
    ring.push(1.3, 0.08);

    expect(ring.size).toBe(2);
    const samples = ring.getRecent();
    expect(samples[0].videoTimeSec).toBeCloseTo(1.0, 6);
    expect(samples[1].videoTimeSec).toBeCloseTo(1.3, 6);
  });

  it('resets cleanly on backward seeks (> 1s) and large forward jumps (> 3s)', () => {
    const ring = new RmsEnvelopeRing(64);
    for (let i = 0; i < 10; i++) {
      ring.push(10 + i * 0.1, 0.04); // 10.0 .. 10.9
    }
    expect(ring.size).toBe(10);

    // Large forward jump > 3s -> resets to new contiguous segment
    ring.push(25.0, 0.09);
    expect(ring.size).toBe(1);
    expect(ring.getRecent()[0].videoTimeSec).toBeCloseTo(25.0, 6);

    ring.push(25.1, 0.09);
    ring.push(25.2, 0.09);
    expect(ring.size).toBe(3);

    // Backward seek > 1s -> resets to new contiguous segment
    ring.push(18.0, 0.07);
    expect(ring.size).toBe(1);
    expect(ring.getRecent()[0].videoTimeSec).toBeCloseTo(18.0, 6);

    // Clear empties everything
    ring.clear();
    expect(ring.size).toBe(0);
    expect(ring.getRecent()).toEqual([]);
  });

  it('handles minor pause/resume timestamp overlap (< 1s) while staying monotonic', () => {
    const ring = new RmsEnvelopeRing(64);
    ring.push(10.0, 0.04);
    ring.push(10.1, 0.05);
    ring.push(10.2, 0.06);
    ring.push(10.3, 0.07);

    // Pause/resume re-emits starting at 10.15
    ring.push(10.15, 0.08);
    const samples = ring.getRecent();
    expect(samples.map((s) => Number(s.videoTimeSec.toFixed(2)))).toEqual([10.0, 10.1, 10.15]);
    expect(samples[2].rms).toBeCloseTo(0.08, 5);
  });
});
