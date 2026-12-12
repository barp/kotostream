import {
  type CompactAudioResult,
  decodeWavBase64ToPcm,
  encodeAudioCompact,
  resampleFloat32,
  spliceDialogueSegmentsPcm,
} from './audio-dsp';

export const CONDENSED_SAMPLE_RATE = 24000;
const DEFAULT_MAX_DURATION_SEC = 16 * 60; // 16 minutes of dialogue audio
const EMPTY_INT16 = new Int16Array(0);

interface RecordedChunk {
  startSec: number;
  endSec: number;
  pcm: Int16Array;
  passId: number;
}

function floatToInt16(sample: number): number {
  const clamped = sample < -1 ? -1 : sample > 1 ? 1 : sample;
  return clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff);
}

function computeRms(samples: Float32Array): number {
  if (samples.length === 0) return 0;
  let sumSq = 0;
  for (let i = 0; i < samples.length; i++) {
    const v = samples[i];
    sumSq += v * v;
  }
  return Math.sqrt(sumSq / samples.length);
}

/**
 * Rolling memory-bounded episode dialogue recorder storing 24 kHz mono Int16 PCM chunks
 * tagged with exact media timestamps (`[startSec, endSec]`).
 *
 * Uses Int16Array storage (half the RAM of Float32Array) and O(1) amortized head eviction
 * so full anime/drama episodes can be condensed into KotoCast podcast audio in <2 seconds.
 */
export class EpisodeDialogueRecorder {
  public readonly sampleRate: number;
  private readonly maxSamples: number;
  private chunks: RecordedChunk[] = [];
  private headIndex = 0;
  private totalSamples = 0;
  private currentPassId = 0;
  private lastEndSec: number | null = null;

  constructor(maxDurationSec = DEFAULT_MAX_DURATION_SEC, targetSampleRate = CONDENSED_SAMPLE_RATE) {
    this.sampleRate = Math.max(8000, Math.round(targetSampleRate));
    this.maxSamples = Math.max(
      this.sampleRate,
      Math.floor(Math.max(1, maxDurationSec) * this.sampleRate)
    );
  }

  public get capturedDurationSec(): number {
    return this.totalSamples / this.sampleRate;
  }

  public clear(): void {
    this.chunks = [];
    this.headIndex = 0;
    this.totalSamples = 0;
    this.currentPassId = 0;
    this.lastEndSec = null;
  }

  /**
   * Downmixes a stereo (or mono) Web Audio block to mono, resamples to `this.sampleRate` (24 kHz),
   * quantizes to Int16Array, and stores it with its media timestamp interval.
   */
  public pushStereoBlock(
    left: Float32Array,
    right: Float32Array,
    srcSampleRate: number,
    startSec: number,
    endSec: number
  ): void {
    if (
      !left ||
      left.length === 0 ||
      srcSampleRate <= 0 ||
      !Number.isFinite(startSec) ||
      !Number.isFinite(endSec) ||
      endSec <= startSec
    ) {
      return;
    }

    let mono: Float32Array;
    if (!right || right === left || right.length === 0) {
      mono = left;
    } else {
      const len = Math.min(left.length, right.length);
      mono = new Float32Array(len);
      for (let i = 0; i < len; i++) {
        mono[i] = (left[i] + right[i]) * 0.5;
      }
    }

    const resampled = resampleFloat32(mono, srcSampleRate, this.sampleRate);
    if (resampled.length === 0) return;

    const pcm = new Int16Array(resampled.length);
    for (let i = 0; i < resampled.length; i++) {
      pcm[i] = floatToInt16(resampled[i]);
    }

    // Track rewind passes so re-watching a scene replaces rather than duplicates earlier audio
    if (this.lastEndSec !== null && startSec < this.lastEndSec - 0.5) {
      this.currentPassId++;
    }
    this.lastEndSec = endSec;

    this.chunks.push({
      startSec,
      endSec,
      pcm,
      passId: this.currentPassId,
    });
    this.totalSamples += pcm.length;

    while (this.totalSamples > this.maxSamples && this.headIndex < this.chunks.length) {
      const evicted = this.chunks[this.headIndex];
      this.totalSamples -= evicted.pcm.length;
      evicted.pcm = EMPTY_INT16;
      this.headIndex++;
    }

    if (this.headIndex >= 256) {
      this.chunks = this.chunks.slice(this.headIndex);
      this.headIndex = 0;
    }
  }

  /**
   * Extracts normalized `[-1, 1]` mono Float32 PCM covering `[startSec, endSec]`
   * from the most recent playback pass overlapping that window.
   */
  public extractRange(startSec: number, endSec: number): Float32Array | null {
    if (
      this.headIndex >= this.chunks.length ||
      !Number.isFinite(startSec) ||
      !Number.isFinite(endSec) ||
      endSec <= startSec
    ) {
      return null;
    }

    const winStart = Math.max(0, startSec);
    const winEnd = endSec;

    // Select the latest pass that overlaps [winStart, winEnd]
    let targetPassId: number | null = null;
    for (let i = this.chunks.length - 1; i >= this.headIndex; i--) {
      const c = this.chunks[i];
      if (c.endSec > winStart && c.startSec < winEnd) {
        targetPassId = c.passId;
        break;
      }
    }
    if (targetPassId === null) return null;

    const slices: Int16Array[] = [];
    let totalOut = 0;
    let cursorSec = winStart;
    let prevChunkEndSec = -Infinity;

    for (let i = this.headIndex; i < this.chunks.length; i++) {
      if (cursorSec >= winEnd) break;
      const c = this.chunks[i];
      if (c.passId !== targetPassId) continue;
      if (c.startSec >= winEnd) continue;

      const dur = c.endSec - c.startSec;
      if (dur <= 0 || c.pcm.length === 0) continue;

      const isContiguous =
        slices.length > 0 && Math.abs(c.startSec - prevChunkEndSec) <= 0.005;

      if (!isContiguous && c.endSec <= cursorSec) continue;

      let i0: number;
      if (isContiguous) {
        i0 = 0;
      } else {
        const effectiveStart = Math.max(winStart, cursorSec);
        const relStart = Math.max(0, (effectiveStart - c.startSec) / dur);
        i0 = Math.max(0, Math.min(c.pcm.length, Math.floor(relStart * c.pcm.length)));
      }

      const relEnd = Math.min(1, (winEnd - c.startSec) / dur);
      const i1 = Math.max(i0, Math.min(c.pcm.length, Math.ceil(relEnd * c.pcm.length)));

      if (i1 > i0) {
        const sub = c.pcm.subarray(i0, i1);
        slices.push(sub);
        totalOut += sub.length;
        prevChunkEndSec = c.endSec;
        cursorSec = Math.max(cursorSec, Math.min(winEnd, c.endSec));
      }
    }

    const minSamples = Math.max(1, Math.round(0.05 * this.sampleRate));
    if (totalOut < minSamples) return null;

    const out = new Float32Array(totalOut);
    let offset = 0;
    for (const sub of slices) {
      for (let j = 0; j < sub.length; j++) {
        out[offset++] = sub[j] / 32768;
      }
    }
    return out;
  }
}

export interface CondensedAudioCue {
  startSec: number;
  endSec: number;
}

export interface BuildCondensedAudioOptions {
  padMs?: number;
  gapMs?: number;
  bitrateKbps?: number;
}

/**
 * Builds a KotoCast condensed-audio episode by merging overlapping subtitle cue windows,
 * stripping all non-dialogue dead air, mastering every line to even loudness, and encoding
 * compactly (Ogg Opus via WebCodecs or mono 24 kHz WAV fallback).
 */
export async function buildCondensedAudioFromCues(
  recorder: EpisodeDialogueRecorder,
  cues: Array<CondensedAudioCue>,
  options?: BuildCondensedAudioOptions
): Promise<(CompactAudioResult & { lineCount: number }) | null> {
  if (!cues || cues.length === 0) return null;

  const padSec = Math.max(0, (options?.padMs ?? 120) / 1000);
  const gapMs = options?.gapMs ?? 350;
  const bitrateKbps = options?.bitrateKbps ?? 48;

  const expanded: Array<{ startSec: number; endSec: number }> = [];
  for (const cue of cues) {
    if (
      !cue ||
      !Number.isFinite(cue.startSec) ||
      !Number.isFinite(cue.endSec) ||
      cue.endSec <= cue.startSec
    ) {
      continue;
    }
    expanded.push({
      startSec: Math.max(0, cue.startSec - padSec),
      endSec: cue.endSec + padSec,
    });
  }

  if (expanded.length === 0) return null;

  // Sort chronologically and merge overlapping / touching intervals
  expanded.sort((a, b) => a.startSec - b.startSec || a.endSec - b.endSec);
  const merged: Array<{ startSec: number; endSec: number }> = [expanded[0]];
  for (let i = 1; i < expanded.length; i++) {
    const cur = expanded[i];
    const prev = merged[merged.length - 1];
    if (cur.startSec <= prev.endSec) {
      if (cur.endSec > prev.endSec) {
        prev.endSec = cur.endSec;
      }
    } else {
      merged.push(cur);
    }
  }

  const segments: Array<{ left: Float32Array; right: Float32Array; sampleRate: number }> = [];
  const minSpeechRms = 0.0005;

  for (const interval of merged) {
    const pcm = recorder.extractRange(interval.startSec, interval.endSec);
    if (!pcm || pcm.length === 0) continue;
    if (computeRms(pcm) < minSpeechRms) continue;
    segments.push({
      left: pcm,
      right: pcm,
      sampleRate: recorder.sampleRate,
    });
  }

  if (segments.length === 0) return null;

  const spliced = spliceDialogueSegmentsPcm(segments, {
    targetSampleRate: recorder.sampleRate,
    gapMs,
  });
  if (spliced.lineCount === 0 || spliced.left.length === 0) return null;

  const encoded = await encodeAudioCompact(spliced.left, spliced.right, spliced.sampleRate, {
    bitrateKbps,
  });

  return {
    ...encoded,
    lineCount: spliced.lineCount,
  };
}

export interface AnkiBoosterClip {
  word: string;
  audioBase64: string;
  audioMimeType?: string;
  isLeech?: boolean;
}

export interface BuildAnkiBoosterOptions {
  leechRepeats?: number;
  gapMs?: number;
  bitrateKbps?: number;
}

/**
 * Builds a KotoFM Anki Booster audio mix from mined sentence clips, repeating tough leech
 * cards (`leechRepeats`, default 2) with a comfortable breathing pause so commuters reinforce
 * hard vocabulary passively.
 */
export async function buildAnkiBoosterMix(
  clips: Array<AnkiBoosterClip>,
  options?: BuildAnkiBoosterOptions
): Promise<(CompactAudioResult & { lineCount: number }) | null> {
  if (!clips || clips.length === 0) return null;

  const leechRepeats = Math.max(1, Math.min(5, Math.round(options?.leechRepeats ?? 2)));
  const gapMs = options?.gapMs ?? 450;
  const bitrateKbps = options?.bitrateKbps ?? 48;

  const segments: Array<{ left: Float32Array; right: Float32Array; sampleRate: number }> = [];
  const minSpeechRms = 0.0003;

  for (const clip of clips) {
    if (!clip || typeof clip.audioBase64 !== 'string' || !clip.audioBase64.trim()) continue;
    const decoded = decodeWavBase64ToPcm(clip.audioBase64);
    if (!decoded || decoded.left.length === 0) continue;
    if (computeRms(decoded.left) < minSpeechRms && computeRms(decoded.right) < minSpeechRms) {
      continue;
    }

    const repeats = clip.isLeech ? leechRepeats : 1;
    for (let r = 0; r < repeats; r++) {
      segments.push(decoded);
    }
  }

  if (segments.length === 0) return null;

  const spliced = spliceDialogueSegmentsPcm(segments, {
    targetSampleRate: CONDENSED_SAMPLE_RATE,
    gapMs,
  });
  if (spliced.lineCount === 0 || spliced.left.length === 0) return null;

  const encoded = await encodeAudioCompact(spliced.left, spliced.right, spliced.sampleRate, {
    bitrateKbps,
  });

  return {
    ...encoded,
    lineCount: spliced.lineCount,
  };
}
