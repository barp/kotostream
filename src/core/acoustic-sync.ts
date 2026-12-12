import type { AcousticSyncResult, RmsFrameSample } from '../types';

export interface AcousticSyncCue {
  startSec: number;
  endSec: number;
}

export interface AcousticSyncOptions {
  minOffsetSec?: number;
  maxOffsetSec?: number;
  coarseStepSec?: number;
  fineStepSec?: number;
  minSamples?: number;
  minActiveSec?: number;
}

const DEFAULT_RING_CAPACITY = 3000; // ~64 seconds at 21.3ms/frame (1024 samples @ 48 kHz)
const MAX_FORWARD_JUMP_SEC = 3.0;
const MAX_BACKWARD_SEEK_SEC = 1.0;

const GRID_BIN_SEC = 0.02; // 20ms uniform grid (matches AudioWorklet cadence & 0.02s fine search)
const MAX_INTERP_GAP_SEC = 0.25;
const ONSET_LOOKBACK_BINS = 3; // 60ms rising-edge window
const ONSET_WEIGHT = 0.35;
const MIN_SPEECH_PEAK_RMS = 0.0025;
const MIN_DYNAMIC_SPREAD_RMS = 0.002;
const MIN_RELATIVE_CONTRAST = 0.12;
const SIDELOBE_EXCLUSION_SEC = 0.5;

/**
 * Fixed-capacity circular buffer of `(videoTimeSec, rms)` speech-envelope samples.
 *
 * Uses typed arrays so real-time AudioWorklet callbacks incur zero GC allocations on push.
 * Automatically trims minor pause/resume timestamp overlaps (< 1s) to stay strictly sorted,
 * and resets cleanly on backward seeks (> 1s) or large forward jumps (> 3s).
 */
export class RmsEnvelopeRing {
  private readonly capacity: number;
  private readonly times: Float64Array;
  private readonly rmsValues: Float32Array;
  private head = 0;
  private count = 0;

  constructor(capacity = DEFAULT_RING_CAPACITY) {
    this.capacity = Math.max(16, Math.floor(capacity));
    this.times = new Float64Array(this.capacity);
    this.rmsValues = new Float32Array(this.capacity);
  }

  public get size(): number {
    return this.count;
  }

  public clear(): void {
    this.head = 0;
    this.count = 0;
  }

  public push(videoTimeSec: number, rms: number): void {
    if (
      !Number.isFinite(videoTimeSec) ||
      !Number.isFinite(rms) ||
      videoTimeSec < 0 ||
      rms < 0
    ) {
      return;
    }

    if (this.count > 0) {
      const lastIdx = (this.head + this.count - 1) % this.capacity;
      const lastTime = this.times[lastIdx];

      if (
        videoTimeSec < lastTime - MAX_BACKWARD_SEEK_SEC ||
        videoTimeSec > lastTime + MAX_FORWARD_JUMP_SEC
      ) {
        // Major seek or forward jump: start a clean contiguous envelope segment
        this.clear();
      } else if (videoTimeSec < lastTime) {
        // Minor pause/resume overlap: rewind overlapping tail frames so timestamps stay monotonic
        while (this.count > 0) {
          const tailIdx = (this.head + this.count - 1) % this.capacity;
          if (this.times[tailIdx] < videoTimeSec) break;
          this.count--;
        }
      }
    }

    if (this.count === this.capacity) {
      this.times[this.head] = videoTimeSec;
      this.rmsValues[this.head] = rms;
      this.head = (this.head + 1) % this.capacity;
    } else {
      const writeIdx = (this.head + this.count) % this.capacity;
      this.times[writeIdx] = videoTimeSec;
      this.rmsValues[writeIdx] = rms;
      this.count++;
    }
  }

  public getRecent(windowSec?: number): RmsFrameSample[] {
    if (this.count === 0) return [];

    let startOffset = 0;
    if (windowSec !== undefined) {
      if (!Number.isFinite(windowSec) || windowSec <= 0) {
        return [];
      }
      const latestIdx = (this.head + this.count - 1) % this.capacity;
      const cutoff = this.times[latestIdx] - windowSec;

      // Binary search over chronologically ordered circular buffer
      let lo = 0;
      let hi = this.count;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        const idx = (this.head + mid) % this.capacity;
        if (this.times[idx] < cutoff) {
          lo = mid + 1;
        } else {
          hi = mid;
        }
      }
      startOffset = lo;
    }

    const outLen = this.count - startOffset;
    if (outLen <= 0) return [];

    const result = new Array<RmsFrameSample>(outLen);
    for (let i = 0; i < outLen; i++) {
      const idx = (this.head + startOffset + i) % this.capacity;
      result[i] = {
        videoTimeSec: this.times[idx],
        rms: this.rmsValues[idx],
      };
    }
    return result;
  }
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function percentileSorted(sorted: Float32Array, p: number): number {
  const n = sorted.length;
  if (n === 0) return 0;
  if (n === 1) return sorted[0];
  const pos = clamp(p, 0, 1) * (n - 1);
  const lo = Math.floor(pos);
  const hi = Math.min(n - 1, lo + 1);
  const frac = pos - lo;
  return sorted[lo] + frac * (sorted[hi] - sorted[lo]);
}

function smooth3Tap(src: Float32Array, dst: Float32Array): void {
  const n = src.length;
  if (n === 0) return;
  if (n === 1) {
    dst[0] = src[0];
    return;
  }
  dst[0] = 0.75 * src[0] + 0.25 * src[1];
  for (let i = 1; i < n - 1; i++) {
    dst[i] = 0.25 * src[i - 1] + 0.5 * src[i] + 0.25 * src[i + 1];
  }
  dst[n - 1] = 0.25 * src[n - 2] + 0.75 * src[n - 1];
}

function addOnsetEmphasis(smooth: Float32Array, out: Float32Array): void {
  const n = smooth.length;
  for (let i = 0; i < n; i++) {
    const prev = i >= ONSET_LOOKBACK_BINS ? smooth[i - ONSET_LOOKBACK_BINS] : smooth[0];
    const rise = smooth[i] - prev;
    out[i] = smooth[i] + (rise > 0 ? ONSET_WEIGHT * rise : 0);
  }
}

function mergeIntervals(cues: AcousticSyncCue[]): AcousticSyncCue[] {
  if (cues.length === 0) return [];
  const sorted = cues.slice().sort((a, b) => a.startSec - b.startSec || a.endSec - b.endSec);
  const merged: AcousticSyncCue[] = [{ startSec: sorted[0].startSec, endSec: sorted[0].endSec }];
  for (let i = 1; i < sorted.length; i++) {
    const cur = sorted[i];
    const prev = merged[merged.length - 1];
    if (cur.startSec <= prev.endSec) {
      if (cur.endSec > prev.endSec) prev.endSec = cur.endSec;
    } else {
      merged.push({ startSec: cur.startSec, endSec: cur.endSec });
    }
  }
  return merged;
}

/**
 * Estimates subtitle timing offset (`offsetSec`) by aligning the observed audio RMS envelope
 * against the subtitle cue timeline via zero-mean normalized cross-correlation (Pearson r).
 *
 * Sign convention matches `SavedSubtitleTrack.offsetSec`:
 * - Positive `offsetSec` delays subtitles so a cue `[startSec, endSec]` displays at
 *   `[startSec + offsetSec, endSec + offsetSec]` and aligns with spoken audio at `videoTimeSec`.
 * - Negative `offsetSec` advances subtitles.
 *
 * Returns `null` if audio is silent/flat, too short, or has no overlapping cues.
 */
export function estimateSubtitleOffset(
  samples: RmsFrameSample[],
  cues: Array<{ startSec: number; endSec: number }>,
  options?: AcousticSyncOptions
): AcousticSyncResult | null {
  const minOffsetSec = options?.minOffsetSec ?? -10;
  const maxOffsetSec = options?.maxOffsetSec ?? 10;
  const coarseStepSec =
    options?.coarseStepSec && options.coarseStepSec > 0 ? options.coarseStepSec : 0.1;
  const fineStepSec =
    options?.fineStepSec && options.fineStepSec > 0 ? options.fineStepSec : 0.02;
  const minSamples = options?.minSamples ?? 120;
  const minActiveSec = options?.minActiveSec ?? 1.0;

  if (
    !Number.isFinite(minOffsetSec) ||
    !Number.isFinite(maxOffsetSec) ||
    minOffsetSec > maxOffsetSec
  ) {
    return null;
  }

  // 1. Validate & sort RMS samples
  const validSamples: RmsFrameSample[] = [];
  let alreadySorted = true;
  let prevT = -Infinity;
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i];
    if (
      s &&
      Number.isFinite(s.videoTimeSec) &&
      Number.isFinite(s.rms) &&
      s.videoTimeSec >= 0 &&
      s.rms >= 0
    ) {
      if (s.videoTimeSec < prevT) alreadySorted = false;
      prevT = s.videoTimeSec;
      validSamples.push(s);
    }
  }

  if (validSamples.length < minSamples) {
    return null;
  }
  if (!alreadySorted) {
    validSamples.sort((a, b) => a.videoTimeSec - b.videoTimeSec);
  }

  const minT = validSamples[0].videoTimeSec;
  const maxT = validSamples[validSamples.length - 1].videoTimeSec;
  const spanSec = maxT - minT;
  if (spanSec < Math.max(1.5, minActiveSec)) {
    return null;
  }

  // 2. Validate cues and filter to those that can overlap [minT, maxT] across [minOffset, maxOffset]
  const cueWindowMin = minT - maxOffsetSec - 0.5;
  const cueWindowMax = maxT - minOffsetSec + 0.5;
  const validCues: AcousticSyncCue[] = [];
  for (let i = 0; i < cues.length; i++) {
    const c = cues[i];
    if (
      c &&
      Number.isFinite(c.startSec) &&
      Number.isFinite(c.endSec) &&
      c.endSec > c.startSec &&
      c.endSec >= cueWindowMin &&
      c.startSec <= cueWindowMax
    ) {
      validCues.push({ startSec: c.startSec, endSec: c.endSec });
    }
  }

  if (validCues.length === 0) {
    return null;
  }

  // 3. Resample irregular RMS frames onto a uniform 20ms grid over [minT, maxT]
  const gridStart = minT;
  const nBins = Math.floor(spanSec / GRID_BIN_SEC) + 1;
  if (nBins < 25) {
    return null;
  }

  const binSum = new Float64Array(nBins);
  const binCount = new Uint32Array(nBins);

  for (let i = 0; i < validSamples.length; i++) {
    const s = validSamples[i];
    const idx = Math.min(nBins - 1, Math.max(0, Math.floor((s.videoTimeSec - gridStart) / GRID_BIN_SEC)));
    binSum[idx] += s.rms;
    binCount[idx]++;
  }

  const rmsGrid = new Float32Array(nBins);
  const validMask = new Uint8Array(nBins);
  for (let i = 0; i < nBins; i++) {
    if (binCount[i] > 0) {
      rmsGrid[i] = binSum[i] / binCount[i];
      validMask[i] = 1;
    }
  }

  // Linearly interpolate short unobserved gaps (e.g. 21.3ms frames or 50ms inputs) up to 250ms
  const maxGapBins = Math.floor(MAX_INTERP_GAP_SEC / GRID_BIN_SEC);
  let lastValid = -1;
  for (let i = 0; i < nBins; i++) {
    if (validMask[i] === 1) {
      if (lastValid >= 0 && i - lastValid > 1 && i - lastValid - 1 <= maxGapBins) {
        const span = i - lastValid;
        const v0 = rmsGrid[lastValid];
        const v1 = rmsGrid[i];
        for (let k = 1; k < span; k++) {
          rmsGrid[lastValid + k] = v0 + ((v1 - v0) * k) / span;
          validMask[lastValid + k] = 1;
        }
      }
      lastValid = i;
    }
  }

  // Gather valid RMS values for adaptive percentile noise-floor estimation
  let validBinCount = 0;
  for (let i = 0; i < nBins; i++) {
    if (validMask[i] === 1) validBinCount++;
  }
  if (validBinCount < 25) {
    return null;
  }

  const sortedRms = new Float32Array(validBinCount);
  let pIdx = 0;
  for (let i = 0; i < nBins; i++) {
    if (validMask[i] === 1) {
      sortedRms[pIdx++] = rmsGrid[i];
    }
  }
  sortedRms.sort();

  const noiseFloor = percentileSorted(sortedRms, 0.1);
  const speechPeak = percentileSorted(sortedRms, 0.95);
  const spread = speechPeak - noiseFloor;

  // Reject pure silence or constant flat tone/BGM with no speech modulation
  if (
    speechPeak < MIN_SPEECH_PEAK_RMS ||
    spread < MIN_DYNAMIC_SPREAD_RMS ||
    spread / Math.max(speechPeak, 1e-6) < MIN_RELATIVE_CONTRAST
  ) {
    return null;
  }

  // 4. Adaptive speech activity envelope + subtle rising-edge onset emphasis
  const baseline = noiseFloor + 0.12 * spread;
  const denom = Math.max(1e-6, speechPeak - baseline);
  const rawActivity = new Float32Array(nBins);
  let activeBins = 0;

  for (let i = 0; i < nBins; i++) {
    if (validMask[i] === 0) {
      rawActivity[i] = 0;
      continue;
    }
    const norm = clamp((rmsGrid[i] - baseline) / denom, 0, 1.25);
    const act = norm <= 0 ? 0 : Math.min(1, Math.pow(norm, 0.65));
    rawActivity[i] = act;
    if (act > 0.25) activeBins++;
  }

  const activeSec = activeBins * GRID_BIN_SEC;
  if (activeSec < minActiveSec || activeBins > validBinCount * 0.97) {
    return null;
  }

  const smoothObs = new Float32Array(nBins);
  const obsSignal = new Float32Array(nBins);
  smooth3Tap(rawActivity, smoothObs);
  addOnsetEmphasis(smoothObs, obsSignal);

  // Pre-center observed signal over valid bins for exact Pearson correlation
  let sumA = 0;
  for (let i = 0; i < nBins; i++) {
    if (validMask[i] === 1) sumA += obsSignal[i];
  }
  const meanA = sumA / validBinCount;

  const centeredObs = new Float32Array(nBins);
  let varA = 0;
  for (let i = 0; i < nBins; i++) {
    if (validMask[i] === 1) {
      const d = obsSignal[i] - meanA;
      centeredObs[i] = d;
      varA += d * d;
    }
  }
  if (varA <= 1e-6) {
    return null;
  }
  const normA = Math.sqrt(varA);

  // 5. Build unshifted cue-activity + onset grid covering all candidate offsets
  const mergedCues = mergeIntervals(validCues);
  const padSec = 0.25;
  const cueGridStart = gridStart - maxOffsetSec - padSec;
  const cueGridEnd = gridStart + nBins * GRID_BIN_SEC - minOffsetSec + padSec;
  const cueBins = Math.ceil((cueGridEnd - cueGridStart) / GRID_BIN_SEC) + 2;

  const rawCue = new Float32Array(cueBins);
  for (let k = 0; k < mergedCues.length; k++) {
    const c = mergedCues[k];
    const jStart = Math.max(0, Math.floor((c.startSec - cueGridStart) / GRID_BIN_SEC));
    const jEnd = Math.min(cueBins - 1, Math.floor((c.endSec - cueGridStart) / GRID_BIN_SEC));
    for (let j = jStart; j <= jEnd; j++) {
      const binStart = cueGridStart + j * GRID_BIN_SEC;
      const binEnd = binStart + GRID_BIN_SEC;
      const overlap = Math.max(0, Math.min(c.endSec, binEnd) - Math.max(c.startSec, binStart));
      if (overlap > 0) {
        const occ = overlap / GRID_BIN_SEC;
        rawCue[j] = rawCue[j] + occ > 1 ? 1 : rawCue[j] + occ;
      }
    }
  }

  const smoothCue = new Float32Array(cueBins);
  const cueSignal = new Float32Array(cueBins);
  smooth3Tap(rawCue, smoothCue);
  addOnsetEmphasis(smoothCue, cueSignal);

  // Evaluate Pearson correlation between observed speech activity and cues shifted by `offsetSec`
  // A cue [s, e] shifted by `offsetSec` appears at [s + offsetSec, e + offsetSec],
  // so at video time `t` we sample the unshifted cue grid at `u = t - offsetSec`.
  const evalOffset = (offsetSec: number): number => {
    const basePos = (gridStart - offsetSec - cueGridStart) / GRID_BIN_SEC;
    const baseIdx = Math.floor(basePos);
    const frac = basePos - baseIdx;

    let sumC = 0;
    let sumC2 = 0;
    let dotAC = 0;

    if (frac < 1e-6) {
      for (let i = 0; i < nBins; i++) {
        if (validMask[i] === 0) continue;
        const j = baseIdx + i;
        const cVal = j >= 0 && j < cueBins ? cueSignal[j] : 0;
        sumC += cVal;
        sumC2 += cVal * cVal;
        dotAC += centeredObs[i] * cVal;
      }
    } else {
      for (let i = 0; i < nBins; i++) {
        if (validMask[i] === 0) continue;
        const j = baseIdx + i;
        const c0 = j >= 0 && j < cueBins ? cueSignal[j] : 0;
        const c1 = j + 1 >= 0 && j + 1 < cueBins ? cueSignal[j + 1] : 0;
        const cVal = c0 + frac * (c1 - c0);
        sumC += cVal;
        sumC2 += cVal * cVal;
        dotAC += centeredObs[i] * cVal;
      }
    }

    const varC = sumC2 - (sumC * sumC) / validBinCount;
    if (varC <= 1e-6) {
      return 0;
    }
    return clamp(dotAC / (normA * Math.sqrt(varC)), -1, 1);
  };

  // 6. Coarse search over [minOffsetSec, maxOffsetSec]
  const coarseSteps = Math.max(1, Math.round((maxOffsetSec - minOffsetSec) / coarseStepSec));
  const coarseResults: Array<{ offsetSec: number; corr: number }> = [];
  for (let s = 0; s <= coarseSteps; s++) {
    const offset = Math.min(maxOffsetSec, minOffsetSec + s * coarseStepSec);
    coarseResults.push({ offsetSec: offset, corr: evalOffset(offset) });
  }

  // Pick up to top 3 well-separated coarse peaks so narrow peaks between coarse grid points aren't missed
  const sortedCoarse = coarseResults.slice().sort((a, b) => b.corr - a.corr);
  const topSeeds: number[] = [];
  for (let i = 0; i < sortedCoarse.length && topSeeds.length < 3; i++) {
    const cand = sortedCoarse[i].offsetSec;
    if (topSeeds.every((seed) => Math.abs(seed - cand) >= SIDELOBE_EXCLUSION_SEC)) {
      topSeeds.push(cand);
    }
  }

  if (topSeeds.length === 0) {
    return null;
  }

  // 7. Fine search around top coarse peaks
  const fineRadius = Math.max(0.25, coarseStepSec * 2);
  let bestOffset = topSeeds[0];
  let bestCorr = evalOffset(bestOffset);

  for (let k = 0; k < topSeeds.length; k++) {
    const center = topSeeds[k];
    const lo = Math.max(minOffsetSec, center - fineRadius);
    const hi = Math.min(maxOffsetSec, center + fineRadius);
    const steps = Math.max(1, Math.round((hi - lo) / fineStepSec));
    for (let s = 0; s <= steps; s++) {
      const offset = Math.min(hi, lo + s * fineStepSec);
      const corr = evalOffset(offset);
      if (corr > bestCorr) {
        bestCorr = corr;
        bestOffset = offset;
      }
    }
  }

  // Round offset to 2 decimal places and normalize -0 -> 0
  const roundedOffsetRaw = Math.round(bestOffset * 100) / 100;
  const finalOffset = roundedOffsetRaw === 0 ? 0 : roundedOffsetRaw;
  const finalCorr = Math.max(bestCorr, evalOffset(finalOffset));

  // 8. Compute peak-to-sidelobe separation outside +/- 0.5s of the winning peak
  let bestSidelobe = 0;
  for (let i = 0; i < coarseResults.length; i++) {
    const item = coarseResults[i];
    if (Math.abs(item.offsetSec - finalOffset) >= SIDELOBE_EXCLUSION_SEC) {
      if (item.corr > bestSidelobe) {
        bestSidelobe = item.corr;
      }
    }
  }

  // 9. Count cues that align with active speech in the observed audio window
  let overlappingCues = 0;
  let matchedCues = 0;
  for (let i = 0; i < validCues.length; i++) {
    const c = validCues[i];
    const shiftedStart = c.startSec + finalOffset;
    const shiftedEnd = c.endSec + finalOffset;
    const ovStart = Math.max(minT, shiftedStart);
    const ovEnd = Math.min(maxT, shiftedEnd);
    if (ovEnd - ovStart < 0.1) continue;

    overlappingCues++;
    const iStart = Math.max(0, Math.floor((ovStart - gridStart) / GRID_BIN_SEC));
    const iEnd = Math.min(nBins - 1, Math.ceil((ovEnd - gridStart) / GRID_BIN_SEC));
    let actSum = 0;
    let actCount = 0;
    for (let idx = iStart; idx <= iEnd; idx++) {
      if (validMask[idx] === 1) {
        actSum += rawActivity[idx];
        actCount++;
      }
    }
    if (actCount > 0 && actSum / actCount >= 0.15) {
      matchedCues++;
    }
  }

  if (overlappingCues === 0) {
    return null;
  }

  // 10. Trustworthy confidence score in [0, 1] combining peak strength, sidelobe separation, and cue count
  const corrScore = clamp((finalCorr - 0.12) / 0.78, 0, 1);
  const sidelobeMargin = Math.max(0, finalCorr - bestSidelobe);
  const sepScore = clamp(sidelobeMargin / 0.28, 0, 1);
  const cueFactor = matchedCues > 0 ? Math.min(1, 0.55 + 0.15 * matchedCues) : 0.2;

  const rawConfidence =
    corrScore > 0 && sepScore > 0
      ? Math.pow(corrScore, 0.6) * Math.pow(sepScore, 0.4) * cueFactor
      : 0;
  const confidence = Math.round(clamp(rawConfidence, 0, 1) * 1000) / 1000;

  return {
    offsetSec: finalOffset,
    confidence,
    matchedCues,
    samplesUsed: validSamples.length,
  };
}
