import { describe, expect, it } from 'vitest';
import {
  ContiguousMediaClock,
  TARGET_SAMPLE_RATE,
  TimestampedAudioRing,
  encodeWav,
  interleaveStereoToInt16,
  masterSentenceAudioPcm,
  resampleTo16k,
} from '../src/core/audio-dsp';

describe('audio-dsp high-speed playback restoration', () => {
  it('restores 48kHz audio played at 4x (preservesPitch=false) to exact 1x 16kHz duration and pitch', () => {
    // 1 second of 440 Hz tone in episode time, played at 4x speed => 0.25s wall clock at 48kHz (12,000 samples)
    // At 4x with preservesPitch=false, a 440 Hz original tone appears at 1760 Hz in the 48kHz capture stream.
    const captureSampleRate = 48000;
    const playbackRate = 4;
    const wallClockSamples = captureSampleRate / playbackRate; // 12,000 samples = 1.0s of episode time
    const input = new Float32Array(wallClockSamples);
    for (let i = 0; i < wallClockSamples; i++) {
      // 440 cycles over the 1.0s episode segment
      input[i] = Math.sin((2 * Math.PI * 440 * i) / wallClockSamples) * 0.5;
    }

    const effectiveSampleRate = captureSampleRate / playbackRate; // 12,000 Hz
    const restored = resampleTo16k([input], effectiveSampleRate);

    // Restored 16kHz PCM should be exactly 1.0 second = 16,000 samples
    expect(restored.length).toBe(TARGET_SAMPLE_RATE);

    // Count positive-going zero crossings: a 440 Hz sine wave over 1.0s has ~440 crossings!
    let crossings = 0;
    for (let i = 1; i < restored.length; i++) {
      if (restored[i - 1] <= 0 && restored[i] > 0) crossings++;
    }
    expect(crossings).toBeGreaterThanOrEqual(438);
    expect(crossings).toBeLessThanOrEqual(442);
  });

  it('restores 44.1kHz audio played at 4x speed to exact 1x 16kHz duration', () => {
    const captureSampleRate = 44100;
    const playbackRate = 4;
    const episodeSec = 2;
    const wallClockSamples = Math.round((captureSampleRate / playbackRate) * episodeSec);
    const input = new Float32Array(wallClockSamples).fill(0.25);

    const restored = resampleTo16k([input], captureSampleRate / playbackRate);
    expect(Math.abs(restored.length - TARGET_SAMPLE_RATE * episodeSec)).toBeLessThanOrEqual(2);
    expect(restored[1000]).toBeGreaterThan(7000);
  });

  it('downsamples 48kHz audio at 2x speed (24kHz effective) to 16kHz', () => {
    const effectiveSampleRate = 24000;
    const input = new Float32Array(effectiveSampleRate).fill(-0.5); // 1.0s episode audio
    const restored = resampleTo16k([input], effectiveSampleRate);
    expect(restored.length).toBe(TARGET_SAMPLE_RATE);
    expect(restored[500]).toBeLessThan(-15000);
  });

  it('encodes a valid 16kHz mono PCM WAV header', () => {
    const samples = new Int16Array(1600);
    const wav = encodeWav(samples, TARGET_SAMPLE_RATE);
    expect(wav.byteLength).toBe(44 + samples.length * 2);
    const header = String.fromCharCode(...wav.slice(0, 4), ...wav.slice(8, 12));
    expect(header).toBe('RIFFWAVE');
    const view = new DataView(wav.buffer);
    expect(view.getUint32(24, true)).toBe(16000);
    expect(view.getUint16(22, true)).toBe(1);
    expect(view.getUint16(34, true)).toBe(16);
  });
});

describe('TimestampedAudioRing exact sentence extraction', () => {
  function pushTaggedAudio(
    ring: TimestampedAudioRing,
    startSec: number,
    endSec: number,
    amplitude: number,
    stepSec = 0.05
  ) {
    const samplesPerStep = Math.round(TARGET_SAMPLE_RATE * stepSec);
    for (let t = startSec; t < endSec - 1e-6; t += stepSec) {
      const nextT = Math.min(endSec, t + stepSec);
      const count = Math.max(1, Math.round((nextT - t) * TARGET_SAMPLE_RATE));
      const frame = new Int16Array(count).fill(amplitude);
      ring.push(frame, t, nextT);
    }
    void samplesPerStep;
  }

  it('extracts from the exact start of the sentence even when video kept playing past endTimeSec', () => {
    const ring = new TimestampedAudioRing(60);
    // Previous line [6.0, 9.5]: amplitude 1000
    pushTaggedAudio(ring, 6.0, 9.5, 1000);
    // Gap [9.5, 10.0]: silence
    pushTaggedAudio(ring, 9.5, 10.0, 0);
    // Target sentence [10.0, 13.0]: start marker 4000 for first 0.5s, body 5000
    pushTaggedAudio(ring, 10.0, 10.5, 4000);
    pushTaggedAudio(ring, 10.5, 13.0, 5000);
    // User didn't pause until 15.5s (next line/BGM playing at amplitude 9000)
    pushTaggedAudio(ring, 13.0, 15.5, 9000);

    const extracted = ring.sliceByTimeRange(10.0, 13.0, 0.2, 0.2);
    expect(extracted).not.toBeNull();
    // Should cover ~[9.8, 13.2] -> ~3.4s (with leading silence trimmed up to ~10.0 - 0.14s pad)
    // Crucially: must contain the start marker (4000) at the beginning, NOT skip to 12.0s!
    expect(extracted!.some((s) => s === 4000)).toBe(true);
    expect(extracted!.some((s) => s === 5000)).toBe(true);
    // Duration should be around 3.0-3.5s, not shifted into [12.0, 15.5]
    const durSec = extracted!.length / TARGET_SAMPLE_RATE;
    expect(durSec).toBeGreaterThanOrEqual(3.0);
    expect(durSec).toBeLessThanOrEqual(3.6);
  });

  it('extracts from the exact start of the sentence even when paused mid-sentence', () => {
    const ring = new TimestampedAudioRing(60);
    pushTaggedAudio(ring, 5.0, 9.8, 1000);
    // Target sentence starts at 10.0, user pauses at 11.4 (before 13.5 end)
    pushTaggedAudio(ring, 10.0, 10.4, 4000);
    pushTaggedAudio(ring, 10.4, 11.4, 5000);

    const extracted = ring.sliceByTimeRange(10.0, 13.5, 0.15, 0.15);
    expect(extracted).not.toBeNull();
    expect(extracted![Math.floor(TARGET_SAMPLE_RATE * 0.25)]).toBe(4000);
    const durSec = extracted!.length / TARGET_SAMPLE_RATE;
    expect(durSec).toBeGreaterThanOrEqual(1.3);
    expect(durSec).toBeLessThanOrEqual(1.7);
  });

  it('uses only the latest playback pass after a rewind/seek', () => {
    const ring = new TimestampedAudioRing(60);
    // First pass: [10.0, 12.0] with amplitude 3000
    pushTaggedAudio(ring, 10.0, 12.0, 3000);
    // User rewinds to 9.8s and plays again with amplitude 7000
    pushTaggedAudio(ring, 9.8, 12.2, 7000);

    const extracted = ring.sliceByTimeRange(10.0, 12.0, 0.1, 0.1);
    expect(extracted).not.toBeNull();
    expect(extracted!.every((s) => s === 7000)).toBe(true);
    const durSec = extracted!.length / TARGET_SAMPLE_RATE;
    expect(durSec).toBeGreaterThanOrEqual(2.0);
    expect(durSec).toBeLessThanOrEqual(2.3);
  });

  it('reports incomplete coverage when paused mid-sentence and stitches seamlessly once finished', () => {
    const ring = new TimestampedAudioRing(60);
    // User watched up to 11.4s of a [10.0, 13.5] sentence and paused
    pushTaggedAudio(ring, 10.0, 11.4, 4000);

    const before = ring.getCoverage(10.0, 13.5);
    expect(before.hasStart).toBe(true);
    expect(before.hasEnd).toBe(false);
    expect(before.coveredEndSec).toBeCloseTo(11.4, 1);

    // Silent on-demand capture continues from 11.4s to 13.8s
    pushTaggedAudio(ring, 11.4, 13.8, 5000);

    const after = ring.getCoverage(10.0, 13.5);
    expect(after.hasStart).toBe(true);
    expect(after.hasEnd).toBe(true);

    const extracted = ring.sliceByTimeRange(10.0, 13.5, 0.2, 0.2);
    expect(extracted).not.toBeNull();
    expect(extracted!.some((s) => s === 4000)).toBe(true);
    expect(extracted!.some((s) => s === 5000)).toBe(true);
    const durSec = extracted!.length / TARGET_SAMPLE_RATE;
    expect(durSec).toBeGreaterThanOrEqual(3.5);
    expect(durSec).toBeLessThanOrEqual(3.9);
  });

  it('startNewSegment isolates a fresh backward seek even for small (<0.5s) rewinds', () => {
    const ring = new TimestampedAudioRing(60);
    pushTaggedAudio(ring, 10.0, 10.3, 2000);
    ring.startNewSegment();
    pushTaggedAudio(ring, 9.8, 12.2, 8000);

    const extracted = ring.sliceByTimeRange(10.0, 12.0, 0.1, 0.1);
    expect(extracted).not.toBeNull();
    expect(extracted!.every((s) => s === 8000)).toBe(true);
  });

  it('preserves native 48 kHz stereo L/R channel alignment through TimestampedAudioRing and encodeWav', () => {
    const sampleRate = 48000;
    const ring = new TimestampedAudioRing(10, sampleRate, 2);
    const stepSec = 0.05;
    const framesPerStep = Math.round(sampleRate * stepSec);

    // Push 2 seconds of 48 kHz stereo where Left = +0.5 (~16384) and Right = -0.25 (~-8192)
    for (let t = 5.0; t < 7.0 - 1e-6; t += stepSec) {
      const left = new Float32Array(framesPerStep).fill(0.5);
      const right = new Float32Array(framesPerStep).fill(-0.25);
      const interleaved = interleaveStereoToInt16(left, right);
      ring.push(interleaved, t, t + stepSec);
    }

    const sliced = ring.sliceByTimeRange(5.3, 6.4, 0.1, 0.1);
    expect(sliced).not.toBeNull();
    // Must be even length (stereo L/R pairs) and preserve L > 0, R < 0 on every frame!
    expect(sliced!.length % 2).toBe(0);
    for (let i = 0; i < sliced!.length; i += 2) {
      expect(sliced![i]).toBeGreaterThan(15000);
      expect(sliced![i + 1]).toBeLessThan(-7000);
    }

    const wav = encodeWav(sliced!, sampleRate, 2);
    const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
    expect(view.getUint16(22, true)).toBe(2); // 2 channels (stereo)
    expect(view.getUint32(24, true)).toBe(48000); // 48 kHz
    expect(view.getUint32(28, true)).toBe(48000 * 4); // byteRate = 192000
    expect(view.getUint16(32, true)).toBe(4); // blockAlign = 4 bytes/frame
  });

  it('fallback sliceRecent scans past long pause silence without cutting off the sentence start', () => {
    const ring = new TimestampedAudioRing(60);
    // 3-second sentence (amplitude 6000) followed by 8 seconds of silence
    pushTaggedAudio(ring, 0, 3.0, 6000);
    pushTaggedAudio(ring, 3.0, 11.0, 0);

    const extracted = ring.sliceRecent(3000);
    expect(extracted).not.toBeNull();
    const durSec = extracted!.length / TARGET_SAMPLE_RATE;
    expect(durSec).toBeGreaterThanOrEqual(2.8);
    expect(durSec).toBeLessThanOrEqual(3.3);
  });

  it('never substitutes recent speech for a cue window the ring does not cover (backward seek mining)', () => {
    const ring = new TimestampedAudioRing(60);
    // The user watched 300.0-304.0 (amplitude 7000), then seeked BACK via the subtitle
    // panel to an older line at 120.0-124.0 that has NOT re-played yet.
    pushTaggedAudio(ring, 300.0, 304.0, 7000);

    // Coverage for the old line must be reported as missing…
    const coverage = ring.getCoverage(120.0, 124.0, 0.2);
    expect(coverage.hasStart).toBe(false);
    expect(coverage.hasEnd).toBe(false);

    // …and the exact-range slice must return NOTHING (the caller re-captures the sentence)
    // rather than audio of whatever was playing near the playhead (amplitude 7000)!
    const extracted = ring.sliceByTimeRange(120.0, 124.0, 0.25, 0.25);
    expect(extracted).toBeNull();

    // Once the old line re-plays (after the silent re-capture), coverage completes and the
    // slice returns the fresh pass — never stale audio from the other position.
    ring.startNewSegment();
    pushTaggedAudio(ring, 119.75, 124.3, 3000);
    const recovered = ring.sliceByTimeRange(120.0, 124.0, 0.25, 0.25);
    expect(recovered).not.toBeNull();
    expect(recovered!.some((s) => Math.abs(s) === 3000)).toBe(true);
    expect(recovered!.some((s) => Math.abs(s) === 7000)).toBe(false);
    const recoveredCoverage = ring.getCoverage(120.0, 124.0, 0.2);
    expect(recoveredCoverage.hasStart).toBe(true);
    expect(recoveredCoverage.hasEnd).toBe(true);
  });

  it('keeps a single segment and avoids duplicate samples across mid-sentence pause/resume timestamp overlap', () => {
    const ring = new TimestampedAudioRing(60);
    // User watches 10.0-11.2, pauses (auto-pause on hover), then resumes from 11.2
    // Pipeline latency (~0.08s) + frame duration (~0.05s) + jitter causes first resumed frame
    // to start ~0.2s behind the previous frame's endSec.
    pushTaggedAudio(ring, 10.0, 11.2, 4000);
    pushTaggedAudio(ring, 11.0, 13.4, 5000);

    const cov = ring.getCoverage(10.0, 13.0, 0.2);
    expect(cov.hasStart).toBe(true);
    expect(cov.hasEnd).toBe(true);

    const sliced = ring.sliceByTimeRange(10.0, 13.0, 0.2, 0.2);
    expect(sliced).not.toBeNull();
    // Must contain both pre-pause (4000) and post-resume (5000) audio without duplicating the 0.2s overlap
    expect(sliced!.some((s) => s === 4000)).toBe(true);
    expect(sliced!.some((s) => s === 5000)).toBe(true);
    const durSec = sliced!.length / TARGET_SAMPLE_RATE;
    expect(durSec).toBeGreaterThanOrEqual(3.0);
    expect(durSec).toBeLessThanOrEqual(3.3);
  });

  it('preserves short or quiet sentence cues instead of rejecting them after silence trimming', () => {
    const ring = new TimestampedAudioRing(60);
    // Short 0.22s exclamation ("あ！") surrounded by very quiet audio (below trim threshold 80)
    pushTaggedAudio(ring, 20.0, 20.22, 40);

    const sliced = ring.sliceByTimeRange(20.0, 20.22, 0.0, 0.0);
    expect(sliced).not.toBeNull();
    const durSec = sliced!.length / TARGET_SAMPLE_RATE;
    expect(durSec).toBeGreaterThanOrEqual(0.2);
  });
});

describe('zero-pop ContiguousMediaClock, ring continuity, and studio mastering', () => {
  it('eliminates periodic jitter popping on a continuous 48 kHz stereo sine wave under aggressive +/-25ms clock jitter', () => {
    const sampleRate = 48000;
    const chunkFrames = 1024;
    const ring = new TimestampedAudioRing(60, sampleRate, 2);
    const clock = new ContiguousMediaClock();

    const freq = 440;
    const amp = 0.5;
    const totalChunks = 150; // ~3.2s of audio starting at media t=10.0s
    const baseWallMs = 1_700_000_000_000;
    let sampleCursor = 0;

    // Alternating +/-25ms wall-clock & VIDEO_TIME_SYNC jitter (which previously chopped ~200-1000 samples every frame!)
    const jitterPatternMs = [0, 22, -19, 14, -24, 18, -12, 25, -21, 9];

    for (let c = 0; c < totalChunks; c++) {
      const left = new Float32Array(chunkFrames);
      const right = new Float32Array(chunkFrames);
      for (let i = 0; i < chunkFrames; i++) {
        const s = Math.sin((2 * Math.PI * freq * (sampleCursor + i)) / sampleRate) * amp;
        left[i] = s;
        right[i] = s * 0.8;
      }
      sampleCursor += chunkFrames;

      const trueElapsedSec = sampleCursor / sampleRate;
      const jitterMs = jitterPatternMs[c % jitterPatternMs.length];
      const noisyNowMs = baseWallMs + trueElapsedSec * 1000 + jitterMs;
      const syncMediaTime = 10.0 + trueElapsedSec + ((c % 3) - 1) * 0.015;

      const tick = clock.advance(chunkFrames, sampleRate, noisyNowMs, 0.075, {
        received: true,
        timeSec: syncMediaTime,
        wallMs: noisyNowMs,
        playing: true,
        playbackRate: 1,
      });

      if (tick.startNewSegment) ring.startNewSegment();
      ring.push(interleaveStereoToInt16(left, right), tick.startSec, tick.endSec, {
        contiguous: tick.contiguous,
      });
    }

    const detailed = ring.sliceByTimeRangeDetailed(10.5, 12.5, 0.2, 0.2);
    expect(detailed).not.toBeNull();
    expect(detailed!.spliceOffsets).toEqual([]);

    // Theoretical max adjacent sample delta for 440 Hz @ 48 kHz amp 0.5 is 16384 * 2*pi*440/48000 = ~944.
    // Even ONE dropped/chopped sample causes a sharp discontinuity pop (> 3000-20000).
    let maxLeftDelta = 0;
    let maxRightDelta = 0;
    const pcm = detailed!.samples;
    for (let i = 2; i < pcm.length; i += 2) {
      const dl = Math.abs(pcm[i] - pcm[i - 2]);
      const dr = Math.abs(pcm[i + 1] - pcm[i - 1]);
      if (dl > maxLeftDelta) maxLeftDelta = dl;
      if (dr > maxRightDelta) maxRightDelta = dr;
    }

    expect(maxLeftDelta).toBeLessThan(1050);
    expect(maxRightDelta).toBeLessThan(850);
  });

  it('detects mid-sentence pause/resume splice points and smooths the step discontinuity cleanly', () => {
    const sampleRate = 48000;
    const ring = new TimestampedAudioRing(60, sampleRate, 2);
    const halfFrames = sampleRate; // 1.0s

    // Pre-pause [10.0, 11.0]: ends near +0.65
    const left1 = new Float32Array(halfFrames).fill(0.65);
    const right1 = new Float32Array(halfFrames).fill(0.65);
    // Add slight AC carrier so it's not pure DC (DC blocker preserves AC)
    for (let i = 0; i < halfFrames; i++) {
      const v = Math.sin((2 * Math.PI * 300 * i) / sampleRate) * 0.6;
      left1[i] = v;
      right1[i] = v;
    }
    // Force boundary sample right at +0.65 -> -0.65 step jump across pause/resume
    const left2 = new Float32Array(halfFrames);
    const right2 = new Float32Array(halfFrames);
    for (let i = 0; i < halfFrames; i++) {
      // Opposite phase sine starting at -0.65 (huge discontinuity at splice!)
      const v = -Math.cos((2 * Math.PI * 300 * i) / sampleRate) * 0.65;
      left2[i] = v;
      right2[i] = v;
    }
    // End of part 1 near +0.65 (at phase pi/2)
    for (let i = 0; i < halfFrames; i++) {
      const v = Math.cos((2 * Math.PI * 300 * (halfFrames - 1 - i)) / sampleRate) * 0.65;
      left1[i] = v;
      right1[i] = v;
    }

    ring.push(interleaveStereoToInt16(left1, right1), 10.0, 11.0, { contiguous: false });
    ring.push(interleaveStereoToInt16(left2, right2), 11.0, 12.0, { contiguous: false });

    const detailed = ring.sliceByTimeRangeDetailed(10.0, 12.0, 0.0, 0.0);
    expect(detailed).not.toBeNull();
    expect(detailed!.spliceOffsets.length).toBe(1);

    const spliceIdx = detailed!.spliceOffsets[0];
    const rawStep = Math.abs(detailed!.samples[spliceIdx * 2] - detailed!.samples[(spliceIdx - 1) * 2]);
    expect(rawStep).toBeGreaterThan(30000); // Massive raw pop before mastering

    const mastered = masterSentenceAudioPcm(detailed!.samples, sampleRate, 2, {
      spliceOffsets: detailed!.spliceOffsets,
      normalize: false,
      declick: false,
    });

    const masteredStep = Math.abs(mastered[spliceIdx * 2] - mastered[(spliceIdx - 1) * 2]);
    expect(masteredStep).toBeLessThan(1500); // Step pop completely eliminated!
  });

  it('removes DC offset, erases isolated digital glitch clicks, and guarantees zero-amplitude Hann fades at edges', () => {
    const sampleRate = 48000;
    const frames = sampleRate; // 1.0s
    const left = new Float32Array(frames);
    const right = new Float32Array(frames);

    for (let i = 0; i < frames; i++) {
      // 350 Hz tone + huge +0.30 DC offset
      const s = Math.sin((2 * Math.PI * 350 * i) / sampleRate) * 0.35 + 0.3;
      left[i] = s;
      right[i] = s;
    }
    // Inject isolated 1-sample and 2-sample digital glitch clicks
    left[20000] = -0.95;
    right[20000] = -0.95;
    left[30000] = 0.98;
    left[30001] = 0.96;

    const raw = interleaveStereoToInt16(left, right);
    const mastered = masterSentenceAudioPcm(raw, sampleRate, 2, { normalize: false });

    // Edges must be exact 0 (zero boundary click)
    expect(mastered[0]).toBe(0);
    expect(mastered[1]).toBe(0);
    expect(mastered[mastered.length - 2]).toBe(0);
    expect(mastered[mastered.length - 1]).toBe(0);

    // DC mean must be stripped to near zero
    let sumL = 0;
    for (let i = 0; i < mastered.length; i += 2) sumL += mastered[i];
    expect(Math.abs(sumL / frames)).toBeLessThan(80);

    // Both injected digital clicks must be repaired smoothly
    expect(Math.abs(mastered[20000 * 2] - mastered[19999 * 2])).toBeLessThan(1500);
    expect(Math.abs(mastered[30000 * 2] - mastered[29999 * 2])).toBeLessThan(1500);
  });

  it('conservatively levels quiet dialogue without amplifying silence or clipping loud peaks', () => {
    const sampleRate = 48000;
    const frames = sampleRate;

    // Quiet dialogue (~ -26 dBFS)
    const quiet = new Float32Array(frames);
    for (let i = 0; i < frames; i++) {
      quiet[i] = Math.sin((2 * Math.PI * 300 * i) / sampleRate) * 0.05;
    }
    const quietMastered = masterSentenceAudioPcm(interleaveStereoToInt16(quiet, quiet), sampleRate, 2);
    let quietPeak = 0;
    for (let i = 0; i < quietMastered.length; i++) {
      const a = Math.abs(quietMastered[i]);
      if (a > quietPeak) quietPeak = a;
    }
    // Should be boosted (~2.5x max) from ~1638 up to ~4096, never clipped
    expect(quietPeak).toBeGreaterThan(3200);
    expect(quietPeak).toBeLessThan(5500);

    // Near-silent noise floor (~0.001) must NOT be amplified
    const noise = new Float32Array(frames);
    for (let i = 0; i < frames; i++) {
      noise[i] = Math.sin((2 * Math.PI * 300 * i) / sampleRate) * 0.001;
    }
    const noiseMastered = masterSentenceAudioPcm(interleaveStereoToInt16(noise, noise), sampleRate, 2);
    let noisePeak = 0;
    for (let i = 0; i < noiseMastered.length; i++) {
      const a = Math.abs(noiseMastered[i]);
      if (a > noisePeak) noisePeak = a;
    }
    expect(noisePeak).toBeLessThan(60);
  });

  it('anti-aliases above-Nyquist frequencies cleanly during 48 kHz -> 16 kHz Lanczos-3 downsampling', () => {
    // 14 kHz tone is above 8 kHz Nyquist for 16 kHz output; a proper anti-aliased resampler
    // must strongly attenuate it instead of folding it down into an audible 2 kHz whine.
    const srcRate = 48000;
    const input = new Float32Array(srcRate);
    for (let i = 0; i < srcRate; i++) {
      input[i] = Math.sin((2 * Math.PI * 14000 * i) / srcRate) * 0.8;
    }
    const down = resampleTo16k([input], srcRate);
    let sumSq = 0;
    for (let i = 200; i < down.length - 200; i++) {
      const s = down[i] / 32768;
      sumSq += s * s;
    }
    const rms = Math.sqrt(sumSq / (down.length - 400));
    expect(rms).toBeLessThan(0.03); // > 25 dB attenuation of aliased energy
  });

  it('ContiguousMediaClock starts a new segment on large unannounced seeks (> 650ms)', () => {
    const clock = new ContiguousMediaClock();
    const baseMs = 100000;

    const t1 = clock.advance(1024, 48000, baseMs, 0.06, {
      received: true,
      timeSec: 10.0,
      wallMs: baseMs,
      playing: true,
      playbackRate: 1,
    });
    expect(t1.startNewSegment).toBe(false);

    const t2 = clock.advance(1024, 48000, baseMs + 21, 0.06, {
      received: true,
      timeSec: 10.021,
      wallMs: baseMs + 21,
      playing: true,
      playbackRate: 1,
    });
    expect(t2.contiguous).toBe(true);
    expect(t2.startNewSegment).toBe(false);

    // Sudden jump to 45.0s without explicit seeked event
    const t3 = clock.advance(1024, 48000, baseMs + 43, 0.06, {
      received: true,
      timeSec: 45.0,
      wallMs: baseMs + 43,
      playing: true,
      playbackRate: 1,
    });
    expect(t3.contiguous).toBe(false);
    expect(t3.startNewSegment).toBe(true);
  });

  it('records a splice offset even when a post-pause skipped frame leaves the next contiguous frame within 1ms of cursorSec', () => {
    const sampleRate = 48000;
    const ring = new TimestampedAudioRing(60, sampleRate, 2);
    const frameCount = Math.round(sampleRate * 0.5); // 0.5s chunks

    const mkTone = (val: number) =>
      interleaveStereoToInt16(new Float32Array(frameCount).fill(val), new Float32Array(frameCount).fill(val));

    // Pre-pause run ending at 11.000s
    ring.push(mkTone(0.5), 10.0, 10.5, { contiguous: false });
    ring.push(mkTone(0.5), 10.5, 11.0, { contiguous: true });

    // Resumed run starts at 10.501s (skipped because endSec <= 11.000),
    // followed by a contiguous chunk starting at 11.0005s (within 0.5ms of cursorSec!)
    ring.push(mkTone(-0.5), 10.5, 11.0, { contiguous: false });
    ring.push(mkTone(-0.5), 11.0005, 11.5005, { contiguous: true });
    ring.push(mkTone(-0.5), 11.5005, 12.0005, { contiguous: true });

    const detailed = ring.sliceByTimeRangeDetailed(10.0, 12.0, 0.0, 0.0);
    expect(detailed).not.toBeNull();
    // Must detect the non-contiguous splice between pre-pause frame #1 and post-pause frame #3!
    expect(detailed!.spliceOffsets.length).toBe(1);
    expect(detailed!.spliceOffsets[0]).toBeGreaterThan(sampleRate * 0.8);
    expect(detailed!.spliceOffsets[0]).toBeLessThan(sampleRate * 1.2);
  });
});
