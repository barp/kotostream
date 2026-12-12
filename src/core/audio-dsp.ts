export const TARGET_SAMPLE_RATE = 16000;

const LANCZOS_A = 3;
const LANCZOS_LUT_SIZE = 2048;
const LANCZOS_LUT = (() => {
  const table = new Float32Array(LANCZOS_LUT_SIZE + 1);
  table[0] = 1;
  for (let i = 1; i < LANCZOS_LUT_SIZE; i++) {
    const x = (i / LANCZOS_LUT_SIZE) * LANCZOS_A;
    const pix = Math.PI * x;
    const pixOverA = pix / LANCZOS_A;
    table[i] = (Math.sin(pix) / pix) * (Math.sin(pixOverA) / pixOverA);
  }
  table[LANCZOS_LUT_SIZE] = 0;
  return table;
})();

function lanczos3(x: number): number {
  const ax = x < 0 ? -x : x;
  if (ax >= LANCZOS_A) return 0;
  const pos = ax * (LANCZOS_LUT_SIZE / LANCZOS_A);
  const idx = pos | 0;
  const frac = pos - idx;
  return LANCZOS_LUT[idx] + frac * (LANCZOS_LUT[idx + 1] - LANCZOS_LUT[idx]);
}

const IS_LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;
const EMPTY_INT16 = new Int16Array(0);

function floatToInt16(sample: number): number {
  const clamped = sample < -1 ? -1 : sample > 1 ? 1 : sample;
  return clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff);
}

/**
 * Resamples mono Float32 PCM buffers from `effectiveSampleRate` to 16 kHz Int16 PCM
 * using an anti-aliased Lanczos-3 windowed-sinc resampler.
 *
 * Supports both:
 * - Downsampling (effectiveSampleRate > 16000, e.g. 48kHz @ 1x or 24kHz @ 2x) with
 *   bandwidth-scaled low-pass filtering to eliminate aliasing crackle
 * - Upsampling (effectiveSampleRate < 16000, e.g. 12kHz @ 4x or 11.025kHz @ 4x) with
 *   windowed-sinc interpolation to avoid imaging distortion
 *
 * When a video plays at rate R with `preservesPitch = false`, passing
 * `effectiveSampleRate = audioContext.sampleRate / R` restores the audio to
 * 100% normal 1x speed and original pitch.
 */
export function resampleTo16k(buffers: Float32Array[], effectiveSampleRate: number): Int16Array {
  const totalLen = buffers.reduce((sum, b) => sum + b.length, 0);
  if (totalLen === 0 || effectiveSampleRate <= 0) {
    return new Int16Array(0);
  }

  let merged: Float32Array;
  if (buffers.length === 1) {
    merged = buffers[0];
  } else {
    merged = new Float32Array(totalLen);
    let offset = 0;
    for (const b of buffers) {
      merged.set(b, offset);
      offset += b.length;
    }
  }

  if (Math.abs(effectiveSampleRate - TARGET_SAMPLE_RATE) < 1) {
    const out = new Int16Array(merged.length);
    for (let i = 0; i < merged.length; i++) {
      out[i] = floatToInt16(merged[i]);
    }
    return out;
  }

  const ratio = effectiveSampleRate / TARGET_SAMPLE_RATE;
  const outLength = Math.max(1, Math.round(merged.length / ratio));
  const out = new Int16Array(outLength);

  // Scale sinc cutoff when downsampling to attenuate above target Nyquist (8 kHz)
  const filterScale = ratio > 1 ? 1 / ratio : 1;
  const support = ratio > 1 ? LANCZOS_A * ratio : LANCZOS_A;
  const maxIdx = merged.length - 1;

  for (let i = 0; i < outLength; i++) {
    const center = i * ratio;
    const jStart = Math.max(0, Math.ceil(center - support));
    const jEnd = Math.min(maxIdx, Math.floor(center + support));

    let sum = 0;
    let weightSum = 0;
    for (let j = jStart; j <= jEnd; j++) {
      const w = lanczos3((j - center) * filterScale);
      sum += merged[j] * w;
      weightSum += w;
    }

    const sample =
      weightSum > 1e-6 ? sum / weightSum : merged[Math.min(maxIdx, Math.max(0, Math.round(center)))] ?? 0;
    out[i] = floatToInt16(sample);
  }

  return out;
}

/**
 * Converts native-rate Float32 stereo (or mono) Web Audio buffers directly to interleaved Int16 PCM
 * with ZERO downsampling and ZERO mono fold-down, preserving 100% original studio audio quality.
 */
export function interleaveStereoToInt16(
  left: Float32Array,
  right: Float32Array | null
): Int16Array {
  const len = left.length;
  if (!right) {
    const out = new Int16Array(len);
    for (let i = 0; i < len; i++) {
      out[i] = floatToInt16(left[i]);
    }
    return out;
  }

  const out = new Int16Array(len * 2);
  for (let i = 0; i < len; i++) {
    out[i * 2] = floatToInt16(left[i]);
    out[i * 2 + 1] = floatToInt16(right[i]);
  }
  return out;
}

export function trimSilencePcm(
  samples: Int16Array,
  thresholdAmp = 180,
  sampleRate = TARGET_SAMPLE_RATE,
  numChannels = 1
): Int16Array {
  return trimSilencePcmWithOffset(samples, thresholdAmp, sampleRate, numChannels).samples;
}

function trimSilencePcmWithOffset(
  samples: Int16Array,
  thresholdAmp = 180,
  sampleRate = TARGET_SAMPLE_RATE,
  numChannels = 1
): { samples: Int16Array; trimmedStartFrames: number } {
  const channels = Math.max(1, numChannels);
  const totalFrames = Math.floor(samples.length / channels);
  if (totalFrames === 0) return { samples, trimmedStartFrames: 0 };

  const padFrames = Math.floor(sampleRate * 0.14);
  let startFrame = 0;
  let endFrame = totalFrames - 1;

  const framePeak = (frameIdx: number): number => {
    const base = frameIdx * channels;
    let peak = 0;
    for (let c = 0; c < channels; c++) {
      const a = Math.abs(samples[base + c]);
      if (a > peak) peak = a;
    }
    return peak;
  };

  while (startFrame < endFrame && framePeak(startFrame) < thresholdAmp) startFrame++;
  while (endFrame > startFrame && framePeak(endFrame) < thresholdAmp) endFrame--;

  if (startFrame >= endFrame) return { samples, trimmedStartFrames: 0 };
  const paddedStartFrame = Math.max(0, startFrame - padFrames);
  const paddedEndFrame = Math.min(totalFrames, endFrame + 1 + padFrames);
  return {
    samples: samples.subarray(paddedStartFrame * channels, paddedEndFrame * channels),
    trimmedStartFrames: paddedStartFrame,
  };
}

export function encodeWav(
  samples: Int16Array,
  sampleRate = TARGET_SAMPLE_RATE,
  numChannels = 1
): Uint8Array {
  const channels = Math.max(1, numChannels);
  const blockAlign = channels * 2;
  const byteRate = sampleRate * blockAlign;
  const dataSize = samples.length * 2;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);

  const writeStr = (pos: number, str: string) => {
    for (let i = 0; i < str.length; i++) {
      view.setUint8(pos + i, str.charCodeAt(i));
    }
  };

  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, dataSize, true);

  if (IS_LITTLE_ENDIAN) {
    new Uint8Array(buffer, 44, dataSize).set(
      new Uint8Array(samples.buffer, samples.byteOffset, dataSize)
    );
  } else {
    let pos = 44;
    for (let i = 0; i < samples.length; i++) {
      view.setInt16(pos, samples[i], true);
      pos += 2;
    }
  }

  return new Uint8Array(buffer);
}

export function uint8ToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

export interface VideoSyncSnapshot {
  received: boolean;
  timeSec: number;
  wallMs: number;
  playing: boolean;
  playbackRate: number;
}

export interface ClockAdvanceResult {
  startSec: number | null;
  endSec: number | null;
  contiguous: boolean;
  startNewSegment: boolean;
}

/**
 * Sample-clock-driven media timeline tracker that prevents wall-clock (`Date.now()`) and
 * `VIDEO_TIME_SYNC` IPC jitter from ever causing overlapping or chopped frames during
 * continuous playback.
 *
 * Within a continuous run, each incoming audio block advances the media timeline by its exact
 * hardware sample duration `(numFrames / sampleRate) * playbackRate`. Gentle clock skew is
 * absorbed via imperceptible rate slewing (<= 0.25%), while genuine seeks (> 650ms drift)
 * cleanly start a new segment and pause/resume transitions mark a discontinuity for seamless
 * splice crossfading.
 */
export class ContiguousMediaClock {
  private anchored = false;
  private cursorSec = 0;
  private needsDiscontinuity = true;

  public reset(): void {
    this.anchored = false;
    this.cursorSec = 0;
    this.needsDiscontinuity = true;
  }

  public onSeek(): void {
    this.anchored = false;
    this.needsDiscontinuity = true;
  }

  public onPauseTailFinished(): void {
    this.needsDiscontinuity = true;
  }

  public onRateChange(): void {
    this.needsDiscontinuity = true;
  }

  public advance(
    numFrames: number,
    sampleRate: number,
    nowMs: number,
    latencySec: number,
    sync: VideoSyncSnapshot | null
  ): ClockAdvanceResult {
    if (!sync || !sync.received || sampleRate <= 0 || numFrames <= 0) {
      const contiguous = !this.needsDiscontinuity;
      this.needsDiscontinuity = false;
      return { startSec: null, endSec: null, contiguous, startNewSegment: false };
    }

    const rate = Math.max(0.25, sync.playbackRate || 1);
    const frameDurMediaSec = (numFrames / sampleRate) * rate;
    const clampedLatency = Math.max(0.015, Math.min(0.25, latencySec));
    const latencyMediaSec = clampedLatency * rate;

    const elapsedSec = sync.playing
      ? Math.max(0, (nowMs - sync.wallMs) / 1000) * rate
      : Math.min(latencyMediaSec, Math.max(0, (nowMs - sync.wallMs) / 1000) * rate);
    const expectedEndSec = Math.max(0, sync.timeSec + elapsedSec - latencyMediaSec);

    if (!this.anchored) {
      const endSec = expectedEndSec;
      const startSec = Math.max(0, endSec - frameDurMediaSec);
      this.cursorSec = endSec;
      this.anchored = true;
      this.needsDiscontinuity = false;
      return { startSec, endSec, contiguous: false, startNewSegment: false };
    }

    if (this.needsDiscontinuity) {
      const largeJump =
        expectedEndSec < this.cursorSec - 0.6 || expectedEndSec > this.cursorSec + 0.65;
      const endSec = expectedEndSec;
      const startSec = Math.max(0, endSec - frameDurMediaSec);
      this.cursorSec = endSec;
      this.needsDiscontinuity = false;
      return { startSec, endSec, contiguous: false, startNewSegment: largeJump };
    }

    const rawNextEndSec = this.cursorSec + frameDurMediaSec;
    const drift = expectedEndSec - rawNextEndSec;

    // Large unannounced jump (e.g. site player seeked without firing seeked before audio arrived)
    if (Math.abs(drift) > 0.65) {
      const endSec = expectedEndSec;
      const startSec = Math.max(0, endSec - frameDurMediaSec);
      this.cursorSec = endSec;
      return { startSec, endSec, contiguous: false, startNewSegment: true };
    }

    // Ignore normal +/- 60ms wall-clock & video.currentTime IPC jitter completely so contiguous
    // audio frames are NEVER chopped; absorb steady hardware clock skew smoothly at <= 0.25%.
    const maxSlew = frameDurMediaSec * 0.0025;
    const slew =
      Math.abs(drift) > 0.06
        ? Math.max(-maxSlew, Math.min(maxSlew, drift * 0.05))
        : 0;

    const startSec = this.cursorSec;
    const endSec = startSec + frameDurMediaSec + slew;
    this.cursorSec = endSec;

    return { startSec, endSec, contiguous: true, startNewSegment: false };
  }
}

export interface AudioRingPushOptions {
  /** True when `samples` directly follow the previous frame sample-for-sample with zero gap. */
  contiguous?: boolean;
}

interface AudioRingFrame {
  samples: Int16Array;
  startSec: number | null;
  endSec: number | null;
  segmentId: number;
  contiguous: boolean;
}

export interface AudioRangeCoverage {
  hasStart: boolean;
  hasEnd: boolean;
  coveredStartSec: number | null;
  coveredEndSec: number | null;
}

export interface DetailedAudioSlice {
  samples: Int16Array;
  /** Frame indices (in stereo/mono frames, not scalar samples) where non-contiguous runs meet. */
  spliceOffsets: number[];
}

/**
 * Timestamped rolling PCM ring buffer (native-rate stereo or 16 kHz mono Int16) for
 * studio-grade Migaku-style sentence audio extraction.
 *
 * Uses O(1) amortized eviction and tracks sample-contiguous runs so wall-clock jitter
 * can never chop samples out of the middle of continuous audio.
 */
export class TimestampedAudioRing {
  public readonly sampleRate: number;
  public readonly numChannels: number;
  private frames: AudioRingFrame[] = [];
  private headIndex = 0;
  private totalSamples = 0;
  private maxSamples: number;
  private currentSegmentId = 0;
  private lastEndSec: number | null = null;

  constructor(maxDurationSec = 60, sampleRate = TARGET_SAMPLE_RATE, numChannels = 1) {
    this.sampleRate = sampleRate;
    this.numChannels = Math.max(1, numChannels);
    this.maxSamples = Math.max(
      sampleRate * this.numChannels,
      Math.floor(maxDurationSec * sampleRate) * this.numChannels
    );
  }

  public clear(): void {
    this.frames = [];
    this.headIndex = 0;
    this.totalSamples = 0;
    this.currentSegmentId = 0;
    this.lastEndSec = null;
  }

  public startNewSegment(): void {
    this.currentSegmentId++;
    this.lastEndSec = null;
  }

  public get lengthSamples(): number {
    return this.totalSamples;
  }

  public push(
    samples: Int16Array,
    startSec: number | null,
    endSec: number | null,
    options?: AudioRingPushOptions
  ): void {
    if (samples.length === 0) return;

    // Detect large seek/discontinuity so re-watched segments never concatenate with earlier passes.
    // Explicit seeks call startNewSegment() directly; keep a generous 0.6s backward tolerance here
    // so normal pause/resume overlap (~0.12s) and VIDEO_TIME_SYNC jitter never split a sentence.
    let startedNew = false;
    if (startSec !== null && endSec !== null && this.lastEndSec !== null) {
      if (startSec < this.lastEndSec - 0.6 || startSec > this.lastEndSec + 1.5) {
        this.currentSegmentId++;
        startedNew = true;
      }
    }

    if (endSec !== null) {
      this.lastEndSec =
        startedNew || this.lastEndSec === null ? endSec : Math.max(this.lastEndSec, endSec);
    }

    const hasPrevInSegment =
      !startedNew &&
      this.frames.length > this.headIndex &&
      this.frames[this.frames.length - 1].segmentId === this.currentSegmentId;

    this.frames.push({
      samples,
      startSec,
      endSec,
      segmentId: this.currentSegmentId,
      contiguous: Boolean(options?.contiguous) && hasPrevInSegment,
    });
    this.totalSamples += samples.length;

    while (this.totalSamples > this.maxSamples && this.headIndex < this.frames.length) {
      const removed = this.frames[this.headIndex];
      this.totalSamples -= removed.samples.length;
      // Release evicted Int16Array reference immediately so GC can reclaim 48 kHz buffers promptly
      removed.samples = EMPTY_INT16;
      this.headIndex++;
    }

    // Compact head periodically in O(1) amortized time
    if (this.headIndex >= 256) {
      this.frames = this.frames.slice(this.headIndex);
      this.headIndex = 0;
    }
  }

  /**
   * Reports whether the most recent playback segment overlapping `[startSec, endSec]`
   * covers both the start and the end of the requested sentence.
   */
  public getCoverage(
    startSec: number,
    endSec: number,
    toleranceSec = 0.2
  ): AudioRangeCoverage {
    if (this.headIndex >= this.frames.length || !Number.isFinite(startSec) || !Number.isFinite(endSec)) {
      return { hasStart: false, hasEnd: false, coveredStartSec: null, coveredEndSec: null };
    }

    const winStart = Math.max(0, startSec - 0.25);
    const winEnd = Math.max(winStart + 0.5, endSec + 0.25);

    let targetSegmentId: number | null = null;
    for (let i = this.frames.length - 1; i >= this.headIndex; i--) {
      const f = this.frames[i];
      if (f.startSec !== null && f.endSec !== null && f.endSec > winStart && f.startSec < winEnd) {
        targetSegmentId = f.segmentId;
        break;
      }
    }

    if (targetSegmentId === null) {
      return { hasStart: false, hasEnd: false, coveredStartSec: null, coveredEndSec: null };
    }

    let minStart = Infinity;
    let maxEnd = -Infinity;
    for (let i = this.headIndex; i < this.frames.length; i++) {
      const f = this.frames[i];
      if (f.segmentId !== targetSegmentId) continue;
      if (f.startSec === null || f.endSec === null) continue;
      if (f.startSec < minStart) minStart = f.startSec;
      if (f.endSec > maxEnd) maxEnd = f.endSec;
    }

    if (!Number.isFinite(minStart) || !Number.isFinite(maxEnd)) {
      return { hasStart: false, hasEnd: false, coveredStartSec: null, coveredEndSec: null };
    }

    return {
      hasStart: minStart <= Math.max(0, startSec) + toleranceSec,
      hasEnd: maxEnd >= endSec - toleranceSec,
      coveredStartSec: minStart,
      coveredEndSec: maxEnd,
    };
  }

  /**
   * Slices audio covering `[startSec - padBeforeSec, endSec + padAfterSec]` from the most recent
   * playback segment that overlaps that window, returning both the raw PCM and any non-contiguous
   * pause/resume splice frame offsets for seamless crossfading.
   */
  public sliceByTimeRangeDetailed(
    startSec: number,
    endSec: number,
    padBeforeSec = 0.25,
    padAfterSec = 0.25
  ): DetailedAudioSlice | null {
    if (this.headIndex >= this.frames.length || !Number.isFinite(startSec) || !Number.isFinite(endSec)) {
      return null;
    }

    const winStart = Math.max(0, startSec - padBeforeSec);
    const winEnd = Math.max(winStart + 0.5, endSec + padAfterSec);

    // Find the most recent segmentId that overlaps [winStart, winEnd]
    let targetSegmentId: number | null = null;
    for (let i = this.frames.length - 1; i >= this.headIndex; i--) {
      const f = this.frames[i];
      if (f.startSec !== null && f.endSec !== null && f.endSec > winStart && f.startSec < winEnd) {
        targetSegmentId = f.segmentId;
        break;
      }
    }
    if (targetSegmentId === null) return null;

    const slices: Int16Array[] = [];
    const spliceOffsets: number[] = [];
    let outLen = 0;
    let cursorSec = winStart;
    let lastIncludedIndex = -1;

    for (let i = this.headIndex; i < this.frames.length; i++) {
      if (cursorSec >= winEnd) break;
      const f = this.frames[i];
      if (f.segmentId !== targetSegmentId) continue;
      if (f.startSec === null || f.endSec === null) continue;
      if (f.startSec >= winEnd) continue;

      const frameDur = f.endSec - f.startSec;
      if (frameDur <= 0) continue;

      const isDirectContiguousNext =
        slices.length > 0 && f.contiguous && i === lastIncludedIndex + 1;

      if (!isDirectContiguousNext && f.endSec <= cursorSec) continue;

      const numFrames = Math.floor(f.samples.length / this.numChannels);
      let f0: number;
      if (isDirectContiguousNext) {
        // Bit-exact contiguous audio: NEVER chop samples from the head of a continuous stream!
        f0 = 0;
      } else {
        const sliceStartSec = Math.max(winStart, cursorSec);
        const relStart = Math.max(0, (sliceStartSec - f.startSec) / frameDur);
        f0 = Math.max(0, Math.min(numFrames, Math.floor(relStart * numFrames)));
      }

      const relEnd = Math.min(1, (winEnd - f.startSec) / frameDur);
      const f1 = Math.max(f0, Math.min(numFrames, Math.ceil(relEnd * numFrames)));
      const s0 = f0 * this.numChannels;
      const s1 = f1 * this.numChannels;

      if (s1 > s0) {
        if (slices.length > 0 && !isDirectContiguousNext) {
          // Non-contiguous splice (e.g. paused mid-sentence and resumed, even if timestamps land
          // within 2ms after skipping overlapping frames): always record exact frame index so
          // the mastering stage can seamlessly de-pop across the stitch boundary.
          spliceOffsets.push(Math.floor(outLen / this.numChannels));
        }
        const sub = f.samples.subarray(s0, s1);
        slices.push(sub);
        outLen += sub.length;
        lastIncludedIndex = i;
        cursorSec = Math.max(cursorSec, Math.min(winEnd, f.endSec));
      }
    }

    const minRawSamples = this.sampleRate * this.numChannels * 0.1;
    if (outLen < minRawSamples) return null;

    const merged = new Int16Array(outLen);
    let offset = 0;
    for (const sub of slices) {
      merged.set(sub, offset);
      offset += sub.length;
    }

    // Only trim pure digital silence at the outer edges so we never cut off the first syllable;
    // keep the untrimmed window if silence trimming would drop a quiet/short cue below 0.15s.
    const { samples: trimmed, trimmedStartFrames } = trimSilencePcmWithOffset(
      merged,
      80,
      this.sampleRate,
      this.numChannels
    );
    const minTrimmedSamples = this.sampleRate * this.numChannels * 0.15;
    if (trimmed.length >= minTrimmedSamples) {
      const trimmedTotalFrames = Math.floor(trimmed.length / this.numChannels);
      const adjustedSplices = spliceOffsets
        .map((idx) => idx - trimmedStartFrames)
        .filter((idx) => idx > 4 && idx < trimmedTotalFrames - 4);
      return { samples: trimmed, spliceOffsets: adjustedSplices };
    }

    const mergedTotalFrames = Math.floor(merged.length / this.numChannels);
    return {
      samples: merged,
      spliceOffsets: spliceOffsets.filter((idx) => idx > 4 && idx < mergedTotalFrames - 4),
    };
  }

  /**
   * Slices audio covering `[startSec - padBeforeSec, endSec + padAfterSec]` from the most recent
   * playback segment that overlaps that window. Returns `null` if no overlapping timestamped audio
   * is available in the ring buffer.
   */
  public sliceByTimeRange(
    startSec: number,
    endSec: number,
    padBeforeSec = 0.25,
    padAfterSec = 0.25
  ): Int16Array | null {
    return this.sliceByTimeRangeDetailed(startSec, endSec, padBeforeSec, padAfterSec)?.samples ?? null;
  }

  /**
   * Fallback when subtitle timestamps aren't available: scans across the entire buffered history
   * to find the end of the last spoken audio and slices `requestedDurationMs` ending there.
   */
  public sliceRecent(requestedDurationMs = 4500): Int16Array | null {
    const samplesPerSec = this.sampleRate * this.numChannels;
    if (this.totalSamples < samplesPerSec * 0.3) {
      return null;
    }

    const linear = new Int16Array(this.totalSamples);
    let offset = 0;
    for (let i = this.headIndex; i < this.frames.length; i++) {
      const f = this.frames[i];
      linear.set(f.samples, offset);
      offset += f.samples.length;
    }

    const silenceThreshold = 200;
    const totalFrames = Math.floor(linear.length / this.numChannels);
    let speechEndFrame = totalFrames - 1;
    while (speechEndFrame > 0) {
      const base = speechEndFrame * this.numChannels;
      let peak = 0;
      for (let c = 0; c < this.numChannels; c++) {
        const a = Math.abs(linear[base + c]);
        if (a > peak) peak = a;
      }
      if (peak >= silenceThreshold) break;
      speechEndFrame--;
    }

    if (speechEndFrame < this.sampleRate * 0.25) {
      return null;
    }

    const clampedMs = Math.min(60000, Math.max(1500, requestedDurationMs));
    const tailPadFrames = Math.floor(this.sampleRate * 0.18);
    const clipEndFrame = Math.min(totalFrames, speechEndFrame + 1 + tailPadFrames);
    const desiredFrames = Math.floor((clampedMs / 1000) * this.sampleRate);
    const clipStartFrame = Math.max(0, clipEndFrame - desiredFrames);

    const sliced = trimSilencePcm(
      linear.subarray(clipStartFrame * this.numChannels, clipEndFrame * this.numChannels),
      120,
      this.sampleRate,
      this.numChannels
    );
    if (sliced.length < samplesPerSec * 0.25) {
      return null;
    }
    return sliced;
  }
}

export interface MasterAudioOptions {
  /** Frame offsets where two non-contiguous recordings were stitched together. */
  spliceOffsets?: number[];
  /** Raised-cosine fade-in duration in ms (default 12ms). */
  fadeInMs?: number;
  /** Raised-cosine fade-out duration in ms (default 18ms). */
  fadeOutMs?: number;
  /** Remove sub-audible DC bias (< 18 Hz) that causes clicks/thumps (default true). */
  removeDc?: boolean;
  /** Surgically repair isolated 1-4 sample digital glitch impulses (default true). */
  declick?: boolean;
  /** Gently level quiet dialogue without pumping noise or clipping peaks (default true). */
  normalize?: boolean;
}

/**
 * Surgically interpolates isolated digital glitch spikes (e.g. codec packet drops
 * or seek-boundary impulses) while leaving natural speech consonants and transients untouched.
 * Scales max burst length to `sampleRate` so low-rate audio never touches real consonants.
 */
function declickChannelInPlace(ch: Float32Array, sampleRate: number): void {
  const n = ch.length;
  const maxBurstLen = Math.max(1, Math.min(4, Math.round(sampleRate / 12000)));
  const winRadius = Math.max(6, Math.min(12, Math.round(sampleRate / 4000)));
  if (n < winRadius * 2 + maxBurstLen + 2) return;

  const minSpikeAmp = 0.06;

  let i = winRadius;
  while (i < n - winRadius - maxBurstLen) {
    // Check abrupt jump from previous clean sample
    const prev = ch[i - 1];
    const diffIn = Math.abs(ch[i] - prev);
    if (diffIn < minSpikeAmp) {
      i++;
      continue;
    }

    // Estimate local neighborhood activity excluding the candidate 1..4 sample impulse
    let localStepSum = 0;
    let localStepCount = 0;
    for (let k = i - winRadius; k < i - 1; k++) {
      localStepSum += Math.abs(ch[k + 1] - ch[k]);
      localStepCount++;
    }
    for (let k = i + maxBurstLen + 1; k < i + winRadius + maxBurstLen && k + 1 < n; k++) {
      localStepSum += Math.abs(ch[k + 1] - ch[k]);
      localStepCount++;
    }
    const avgLocalStep = localStepCount > 0 ? localStepSum / localStepCount : 0;
    const spikeThreshold = Math.max(minSpikeAmp, avgLocalStep * 9.5);

    if (diffIn <= spikeThreshold) {
      i++;
      continue;
    }

    // Look for rapid return back near `prev` within 1..maxBurstLen samples (characteristic of a digital click/pop)
    let burstEnd = -1;
    for (let len = 1; len <= maxBurstLen; len++) {
      const afterIdx = i + len;
      if (afterIdx >= n) break;
      const after = ch[afterIdx];
      const returnJump = Math.abs(ch[afterIdx - 1] - after);
      const bridgeGap = Math.abs(after - prev);
      // True impulse: huge jump out, huge jump back, and the samples before/after connect smoothly!
      if (returnJump > spikeThreshold * 0.7 && bridgeGap < diffIn * 0.45) {
        burstEnd = afterIdx - 1;
        break;
      }
    }

    if (burstEnd >= i) {
      const x0 = ch[i - 1];
      const x1 = ch[burstEnd + 1];
      const span = burstEnd - i + 2;
      for (let j = i; j <= burstEnd; j++) {
        const t = (j - (i - 1)) / span;
        ch[j] = x0 + (x1 - x0) * t;
      }
      i = burstEnd + 2;
    } else {
      i++;
    }
  }
}

/**
 * Eliminates an instantaneous step discontinuity at `spliceFrame` across a ~12ms Hann-weighted
 * bridge without smearing surrounding speech or altering audio outside the micro-window.
 */
function smoothSpliceInPlace(ch: Float32Array, spliceFrame: number, sampleRate: number): void {
  const n = ch.length;
  const halfWin = Math.min(
    Math.max(8, Math.round(sampleRate * 0.006)),
    spliceFrame,
    n - spliceFrame
  );
  if (halfWin < 4) return;

  const leftVal = ch[spliceFrame - 1];
  const rightVal = ch[spliceFrame];
  const step = rightVal - leftVal;
  if (Math.abs(step) < 1e-4) return;

  const halfStep = step * 0.5;
  for (let k = 0; k < halfWin; k++) {
    // Cosine weight: 1.0 right at the boundary, tapering smoothly to 0.0 at +/- halfWin
    const w = 0.5 * (1 + Math.cos((Math.PI * (k + 0.5)) / halfWin));
    ch[spliceFrame - 1 - k] += halfStep * w;
    ch[spliceFrame + k] -= halfStep * w;
  }
}

/**
 * Studio-grade mastering pass applied to extracted sentence clips before WAV encoding:
 * 1. Per-channel DC offset removal (mean subtraction + 18 Hz high-pass filter)
 * 2. Seamless Hann step-cancellation across any mid-sentence pause/resume splice points
 * 3. Surgical isolated digital click/impulse de-clicking
 * 4. Conservative stereo-linked dialogue leveling + transparent soft-knee peak limiter
 * 5. Raised-cosine (Hann) micro fade-in & fade-out guaranteeing zero boundary clicks
 */
export function masterSentenceAudioPcm(
  samples: Int16Array,
  sampleRate = 48000,
  numChannels = 2,
  options: MasterAudioOptions = {}
): Int16Array {
  const channels = Math.max(1, numChannels);
  const totalFrames = Math.floor(samples.length / channels);
  if (totalFrames === 0) return new Int16Array(0);

  const removeDc = options.removeDc ?? true;
  const declick = options.declick ?? true;
  const normalize = options.normalize ?? true;
  const fadeInMs = options.fadeInMs ?? 12;
  const fadeOutMs = options.fadeOutMs ?? 18;
  const spliceOffsets = options.spliceOffsets ?? [];

  // De-interleave into Float32 channels in [-1, 1]
  const chData: Float32Array[] = [];
  for (let c = 0; c < channels; c++) {
    const buf = new Float32Array(totalFrames);
    for (let i = 0; i < totalFrames; i++) {
      buf[i] = samples[i * channels + c] / 32768;
    }
    chData.push(buf);
  }

  // 1. Smooth any pause/resume splice boundaries BEFORE IIR filtering so step jumps never cause HPF ringing
  if (spliceOffsets.length > 0) {
    for (const spliceFrame of spliceOffsets) {
      if (spliceFrame <= 4 || spliceFrame >= totalFrames - 4) continue;
      for (let c = 0; c < channels; c++) {
        smoothSpliceInPlace(chData[c], spliceFrame, sampleRate);
      }
    }
  }

  // 2. Surgical isolated digital impulse de-clicker (also before HPF to prevent impulse ringing)
  if (declick) {
    for (let c = 0; c < channels; c++) {
      declickChannelInPlace(chData[c], sampleRate);
    }
  }

  // 3. Per-channel DC offset removal (mean subtraction + unity-gain normalized 18 Hz high-pass filter)
  if (removeDc && totalFrames >= 16) {
    const r = Math.exp((-2 * Math.PI * 18) / Math.max(8000, sampleRate));
    const normGain = (1 + r) * 0.5;
    for (let c = 0; c < channels; c++) {
      const ch = chData[c];
      let sum = 0;
      for (let i = 0; i < totalFrames; i++) sum += ch[i];
      const mean = sum / totalFrames;
      if (Math.abs(mean) > 1e-6) {
        for (let i = 0; i < totalFrames; i++) ch[i] -= mean;
      }

      let prevX = ch[0];
      let prevY = ch[0];
      for (let i = 1; i < totalFrames; i++) {
        const x = ch[i];
        const y = normGain * (x - prevX) + r * prevY;
        ch[i] = y;
        prevX = x;
        prevY = y;
      }
    }
  }

  // 4. Stereo-linked conservative dialogue leveling + transparent soft-knee peak limiter
  if (normalize) {
    const activeThreshold = 0.0056; // ~ -45 dBFS
    let activeSumSq = 0;
    let activeCount = 0;
    let maxPeak = 0;

    for (let i = 0; i < totalFrames; i++) {
      let framePeak = 0;
      let frameEnergy = 0;
      for (let c = 0; c < channels; c++) {
        const v = chData[c][i];
        const av = v < 0 ? -v : v;
        if (av > framePeak) framePeak = av;
        frameEnergy += v * v;
      }
      if (framePeak > maxPeak) maxPeak = framePeak;
      if (framePeak >= activeThreshold) {
        activeSumSq += frameEnergy / channels;
        activeCount++;
      }
    }

    const activeRms = activeCount > 0 ? Math.sqrt(activeSumSq / activeCount) : 0;
    let gain = 1;
    if (activeRms > 0.004 && maxPeak > 0.01) {
      const targetRms = 0.11; // ~ -19 dBFS comfortable Anki playback level
      if (activeRms < targetRms) {
        // Cap boost at +8 dB (2.5x) so quiet ambience / room tone never gets pumped;
        // allow brief isolated peaks up to 1.15 pre-limiter so a single plosive does not block leveling.
        gain = Math.min(2.5, targetRms / activeRms, 1.15 / maxPeak);
      } else if (maxPeak > 0.96) {
        gain = 0.96 / maxPeak;
      }
    } else if (maxPeak > 0.96) {
      gain = 0.96 / maxPeak;
    }

    const knee = 0.88;
    const ceiling = 0.985;
    const head = ceiling - knee;
    if (Math.abs(gain - 1) > 0.01 || maxPeak * gain > knee) {
      for (let c = 0; c < channels; c++) {
        const ch = chData[c];
        for (let i = 0; i < totalFrames; i++) {
          let v = ch[i] * gain;
          const av = v < 0 ? -v : v;
          if (av > knee) {
            const excess = (av - knee) / head;
            const limited = knee + head * Math.tanh(excess);
            v = v < 0 ? -limited : limited;
          }
          ch[i] = v;
        }
      }
    }
  }

  // 5. Raised-cosine (Hann) micro fade-in & fade-out for mathematically zero boundary clicks
  const fadeInFrames =
    fadeInMs > 0
      ? Math.min(Math.round((fadeInMs / 1000) * sampleRate), Math.floor(totalFrames * 0.15))
      : 0;
  const fadeOutFrames =
    fadeOutMs > 0
      ? Math.min(Math.round((fadeOutMs / 1000) * sampleRate), Math.floor(totalFrames * 0.2))
      : 0;

  if (fadeInFrames > 1) {
    for (let i = 0; i < fadeInFrames; i++) {
      const g = 0.5 * (1 - Math.cos((Math.PI * i) / fadeInFrames));
      for (let c = 0; c < channels; c++) {
        chData[c][i] *= g;
      }
    }
  }

  if (fadeOutFrames > 1) {
    for (let i = 0; i < fadeOutFrames; i++) {
      const g = 0.5 * (1 - Math.cos((Math.PI * i) / fadeOutFrames));
      const idx = totalFrames - 1 - i;
      for (let c = 0; c < channels; c++) {
        chData[c][idx] *= g;
      }
    }
  }

  // Re-interleave back to Int16Array
  const out = new Int16Array(totalFrames * channels);
  for (let i = 0; i < totalFrames; i++) {
    const base = i * channels;
    for (let c = 0; c < channels; c++) {
      out[base + c] = floatToInt16(chData[c][i]);
    }
  }
  return out;
}
