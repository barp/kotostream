import { afterEach, describe, expect, it } from 'vitest';
import {
  base64ToUint8,
  decodeWavBase64ToPcm,
  encodeAudioCompact,
  encodeWav,
  getOpusPacketSamples48k,
  interleaveStereoToInt16,
  muxOpusPacketsToOgg,
  oggCrc32,
  spliceDialogueSegmentsPcm,
  uint8ToBase64,
} from '../src/core/audio-dsp';
import {
  CONDENSED_SAMPLE_RATE,
  EpisodeDialogueRecorder,
  buildAnkiBoosterMix,
  buildCondensedAudioFromCues,
} from '../src/core/condensed-audio';

function makeSine(length: number, freqHz: number, sampleRate: number, amp = 0.4): Float32Array {
  const out = new Float32Array(length);
  for (let i = 0; i < length; i++) {
    out[i] = Math.sin((2 * Math.PI * freqHz * i) / sampleRate) * amp;
  }
  return out;
}

function makeWavBase64(
  left: Float32Array,
  right: Float32Array | null,
  sampleRate: number
): string {
  const pcm = interleaveStereoToInt16(left, right);
  const wav = encodeWav(pcm, sampleRate, right ? 2 : 1);
  return uint8ToBase64(wav);
}

function rmsOf(buf: Float32Array, start = 0, end = buf.length): number {
  let sumSq = 0;
  const count = Math.max(1, end - start);
  for (let i = start; i < end; i++) {
    sumSq += buf[i] * buf[i];
  }
  return Math.sqrt(sumSq / count);
}

describe('decodeWavBase64ToPcm', () => {
  it('round-trips mono 16-bit PCM WAV accurately', () => {
    const sr = 24000;
    const mono = makeSine(2400, 440, sr, 0.5);
    const b64 = makeWavBase64(mono, null, sr);

    const decoded = decodeWavBase64ToPcm(b64);
    expect(decoded).not.toBeNull();
    expect(decoded!.sampleRate).toBe(sr);
    expect(decoded!.left.length).toBe(mono.length);
    expect(decoded!.right.length).toBe(mono.length);

    let maxErr = 0;
    for (let i = 0; i < mono.length; i++) {
      maxErr = Math.max(maxErr, Math.abs(decoded!.left[i] - mono[i]));
      expect(decoded!.right[i]).toBe(decoded!.left[i]);
    }
    expect(maxErr).toBeLessThan(0.0005);
  });

  it('round-trips stereo 16-bit PCM WAV preserving distinct L/R channels', () => {
    const sr = 48000;
    const left = makeSine(4800, 300, sr, 0.6);
    const right = makeSine(4800, 750, sr, 0.25);
    const b64 = makeWavBase64(left, right, sr);

    const decoded = decodeWavBase64ToPcm(b64);
    expect(decoded).not.toBeNull();
    expect(decoded!.sampleRate).toBe(sr);
    expect(decoded!.left.length).toBe(left.length);
    expect(decoded!.right.length).toBe(right.length);

    let maxErrL = 0;
    let maxErrR = 0;
    for (let i = 0; i < left.length; i++) {
      maxErrL = Math.max(maxErrL, Math.abs(decoded!.left[i] - left[i]));
      maxErrR = Math.max(maxErrR, Math.abs(decoded!.right[i] - right[i]));
    }
    expect(maxErrL).toBeLessThan(0.0005);
    expect(maxErrR).toBeLessThan(0.0005);
  });

  it('handles extra RIFF chunks before data and data-URL prefixes, and rejects corrupt inputs', () => {
    const sr = 16000;
    const mono = makeSine(800, 500, sr, 0.4);
    const rawWav = encodeWav(interleaveStereoToInt16(mono, null), sr, 1);

    // Insert an 8-byte JUNK chunk (4 header + 4 size + 4 payload = 12 bytes) right before `data` (offset 36)
    const withJunk = new Uint8Array(rawWav.byteLength + 12);
    withJunk.set(rawWav.subarray(0, 36), 0);
    withJunk.set([0x4a, 0x55, 0x4e, 0x4b, 0x04, 0x00, 0x00, 0x00, 1, 2, 3, 4], 36);
    withJunk.set(rawWav.subarray(36), 48);
    new DataView(withJunk.buffer).setUint32(4, withJunk.byteLength - 8, true);

    const decoded = decodeWavBase64ToPcm(`data:audio/wav;base64,${uint8ToBase64(withJunk)}`);
    expect(decoded).not.toBeNull();
    expect(decoded!.sampleRate).toBe(sr);
    expect(decoded!.left.length).toBe(mono.length);

    expect(decodeWavBase64ToPcm('')).toBeNull();
    expect(decodeWavBase64ToPcm('!!!not-base64!!!')).toBeNull();
    expect(decodeWavBase64ToPcm(uint8ToBase64(new Uint8Array(64)))).toBeNull();
  });
});

describe('spliceDialogueSegmentsPcm', () => {
  it('levels quiet and loud dialogue segments, resamples mixed rates, and inserts exact silence gaps', () => {
    // Segment 1: quiet 0.5s at 48 kHz (amp 0.05 -> RMS ~0.035)
    const seg1L = makeSine(24000, 320, 48000, 0.05);
    // Segment 2: loud 0.5s at 16 kHz (amp 0.75 -> RMS ~0.53)
    const seg2L = makeSine(8000, 520, 16000, 0.75);

    const result = spliceDialogueSegmentsPcm(
      [
        { left: seg1L, right: seg1L, sampleRate: 48000 },
        { left: seg2L, right: seg2L, sampleRate: 16000 },
      ],
      { targetSampleRate: 24000, gapMs: 350, fadeMs: 12 }
    );

    expect(result.sampleRate).toBe(24000);
    expect(result.lineCount).toBe(2);
    // Expected total: 0.5s + 0.35s + 0.5s = 1.35s
    expect(result.durationSec).toBeCloseTo(1.35, 2);
    expect(result.left.length).toBe(Math.round(1.35 * 24000));

    // Gap region [0.5s .. 0.85s] must be exact silence
    const gapStart = Math.round(0.5 * 24000) + 10;
    const gapEnd = Math.round(0.85 * 24000) - 10;
    expect(rmsOf(result.left, gapStart, gapEnd)).toBe(0);

    // Check segment 1 (boosted) and segment 2 (attenuated) have similar studio-even loudness near ~0.11 RMS
    const seg1Rms = rmsOf(result.left, 2000, 10000);
    const seg2Start = Math.round(0.85 * 24000);
    const seg2Rms = rmsOf(result.left, seg2Start + 2000, seg2Start + 10000);

    expect(seg1Rms).toBeGreaterThan(0.07);
    expect(seg1Rms).toBeLessThan(0.15);
    expect(seg2Rms).toBeGreaterThan(0.07);
    expect(seg2Rms).toBeLessThan(0.15);
    // Loudness ratio between originally 15x-different lines is now within 1.5x!
    expect(Math.max(seg1Rms, seg2Rms) / Math.min(seg1Rms, seg2Rms)).toBeLessThan(1.5);
  });
});

describe('EpisodeDialogueRecorder', () => {
  it('downmixes stereo, downsamples 48kHz to 24kHz, and extracts accurate time ranges', () => {
    const recorder = new EpisodeDialogueRecorder(60, CONDENSED_SAMPLE_RATE);
    const srcRate = 48000;
    const blockSec = 0.05;
    const blockFrames = Math.round(srcRate * blockSec);

    // Push 4 seconds [10.0 .. 14.0]: L=+0.6 sine, R=+0.2 sine => mono mean ~0.4 sine at 400 Hz
    for (let i = 0; i < 80; i++) {
      const startSec = 10.0 + i * blockSec;
      const endSec = startSec + blockSec;
      const left = new Float32Array(blockFrames);
      const right = new Float32Array(blockFrames);
      for (let j = 0; j < blockFrames; j++) {
        const sampleIdx = i * blockFrames + j;
        const wave = Math.sin((2 * Math.PI * 400 * sampleIdx) / srcRate);
        left[j] = wave * 0.6;
        right[j] = wave * 0.2;
      }
      recorder.pushStereoBlock(left, right, srcRate, startSec, endSec);
    }

    expect(recorder.capturedDurationSec).toBeCloseTo(4.0, 1);

    const slice = recorder.extractRange(11.0, 12.5);
    expect(slice).not.toBeNull();
    // 1.5s at 24 kHz = 36,000 samples
    expect(slice!.length).toBeGreaterThanOrEqual(35500);
    expect(slice!.length).toBeLessThanOrEqual(36500);
    // Mono RMS of 0.4 amplitude sine is 0.4 / sqrt(2) ≈ 0.283
    expect(rmsOf(slice!)).toBeGreaterThan(0.24);
    expect(rmsOf(slice!)).toBeLessThan(0.32);

    // Out-of-range request returns null
    expect(recorder.extractRange(50.0, 52.0)).toBeNull();

    recorder.clear();
    expect(recorder.capturedDurationSec).toBe(0);
    expect(recorder.extractRange(11.0, 12.5)).toBeNull();
  });

  it('evicts oldest chunks when exceeding maxDurationSec while retaining newest audio', () => {
    const recorder = new EpisodeDialogueRecorder(3, CONDENSED_SAMPLE_RATE); // 3s cap
    const sr = 24000;
    const stepSec = 0.5;
    const frames = sr * stepSec;

    // Push 6 seconds [0.0 .. 6.0]
    for (let t = 0; t < 6.0; t += stepSec) {
      const tone = makeSine(frames, 300 + t * 50, sr, 0.3);
      recorder.pushStereoBlock(tone, tone, sr, t, t + stepSec);
    }

    expect(recorder.capturedDurationSec).toBeLessThanOrEqual(3.05);
    // [0.0, 1.0] should have been evicted
    expect(recorder.extractRange(0.0, 1.0)).toBeNull();
    // [4.0, 5.5] should still be intact
    const recent = recorder.extractRange(4.0, 5.5);
    expect(recent).not.toBeNull();
    expect(recent!.length).toBeGreaterThanOrEqual(sr * 1.4);
  });
});

describe('buildCondensedAudioFromCues', () => {
  it('merges overlapping cues, strips dead air, and drops uncaptured/silent cues', async () => {
    const recorder = new EpisodeDialogueRecorder(120, CONDENSED_SAMPLE_RATE);
    const sr = CONDENSED_SAMPLE_RATE;
    const pushRange = (startSec: number, endSec: number, amp: number, freqHz = 380) => {
      const step = 0.1;
      for (let t = startSec; t < endSec - 1e-6; t += step) {
        const nextT = Math.min(endSec, t + step);
        const len = Math.max(1, Math.round((nextT - t) * sr));
        const buf = amp > 0 ? makeSine(len, freqHz, sr, amp) : new Float32Array(len);
        recorder.pushStereoBlock(buf, buf, sr, t, nextT);
      }
    };

    // Episode timeline:
    // [0..5]: dead air (OP silence / music outside cues)
    pushRange(0, 5, 0);
    // [5..8]: dialogue cluster (two overlapping/adjacent cues [5.2, 6.4] and [6.5, 7.6] merge with 120ms pad!)
    pushRange(5, 8, 0.35, 350);
    // [8..25]: 17 seconds of dead air to be stripped
    pushRange(8, 25, 0);
    // [25..27]: second dialogue line [25.2, 26.6]
    pushRange(25, 27, 0.3, 500);
    // [30..32]: pure silence cue (should be dropped!)
    pushRange(30, 32, 0);

    const condensed = await buildCondensedAudioFromCues(
      recorder,
      [
        { startSec: 25.2, endSec: 26.6 }, // unsorted intentionally
        { startSec: 5.2, endSec: 6.4 },
        { startSec: 6.5, endSec: 7.6 }, // overlaps with previous once 120ms pad is added!
        { startSec: 30.2, endSec: 31.5 }, // silent -> dropped
        { startSec: 90.0, endSec: 92.0 }, // unrecorded -> dropped
      ],
      { padMs: 120, gapMs: 300 }
    );

    expect(condensed).not.toBeNull();
    // Merged [5.08..7.72] (2.64s) + 0.30s gap + [25.08..26.72] (1.64s) => 2 lines, ~4.58s total (17s dead air stripped!)
    expect(condensed!.lineCount).toBe(2);
    expect(condensed!.durationSec).toBeGreaterThan(4.2);
    expect(condensed!.durationSec).toBeLessThan(5.0);
    expect(condensed!.codec).toBe('wav'); // Node/Vitest fallback
    expect(condensed!.mimeType).toBe('audio/wav');
    expect(condensed!.bytes).toBeGreaterThan(44);

    // Decodes cleanly back to PCM
    const decoded = decodeWavBase64ToPcm(condensed!.base64);
    expect(decoded).not.toBeNull();
    expect(decoded!.sampleRate).toBe(CONDENSED_SAMPLE_RATE);

    // Empty/uncaptured cues return null
    const emptyResult = await buildCondensedAudioFromCues(recorder, [
      { startSec: 200, endSec: 205 },
    ]);
    expect(emptyResult).toBeNull();
  });
});

describe('buildAnkiBoosterMix', () => {
  it('repeats leech clips and safely skips corrupt or empty clips', async () => {
    const sr = 24000;
    const normalClip = makeWavBase64(makeSine(sr * 0.6, 330, sr, 0.3), null, sr);
    const leechClip = makeWavBase64(makeSine(sr * 0.5, 520, sr, 0.25), null, sr);
    const silentClip = makeWavBase64(new Float32Array(sr * 0.4), null, sr);

    const mix = await buildAnkiBoosterMix(
      [
        { word: 'corrupt', audioBase64: 'not-valid-wav!!!', isLeech: true },
        { word: 'empty', audioBase64: '' },
        { word: 'silent', audioBase64: silentClip },
        { word: '普通', audioBase64: normalClip, isLeech: false },
        { word: '難関', audioBase64: leechClip, isLeech: true },
      ],
      { leechRepeats: 2, gapMs: 300 }
    );

    expect(mix).not.toBeNull();
    // 1 normal + 2 leech repeats = 3 lines; 0.6 + 0.5 + 0.5 + 2*0.3 = 2.2s
    expect(mix!.lineCount).toBe(3);
    expect(mix!.durationSec).toBeCloseTo(2.2, 1);
    expect(mix!.bytes).toBeGreaterThan(44);

    // All-corrupt list returns null cleanly
    const allBad = await buildAnkiBoosterMix([
      { word: 'bad1', audioBase64: 'xyz' },
      { word: 'bad2', audioBase64: '' },
    ]);
    expect(allBad).toBeNull();
  });
});

describe('RFC 7845 Ogg Opus muxer & encodeAudioCompact', () => {
  const originalAudioEncoder = (globalThis as Record<string, unknown>).AudioEncoder;
  const originalAudioData = (globalThis as Record<string, unknown>).AudioData;

  afterEach(() => {
    if (originalAudioEncoder === undefined) {
      delete (globalThis as Record<string, unknown>).AudioEncoder;
    } else {
      (globalThis as Record<string, unknown>).AudioEncoder = originalAudioEncoder;
    }
    if (originalAudioData === undefined) {
      delete (globalThis as Record<string, unknown>).AudioData;
    } else {
      (globalThis as Record<string, unknown>).AudioData = originalAudioData;
    }
  });

  it('computes RFC 3533 Ogg CRC-32 matching a bit-by-bit reference implementation', () => {
    const sample = new TextEncoder().encode('OggS-KotoStream-OpusHead-Test-123456789');
    // Independent bit-by-bit non-reflected polynomial 0x04c11db7 reference
    let expected = 0;
    for (let i = 0; i < sample.length; i++) {
      expected ^= sample[i] << 24;
      for (let b = 0; b < 8; b++) {
        expected =
          (expected & 0x80000000) !== 0
            ? ((expected << 1) ^ 0x04c11db7) >>> 0
            : (expected << 1) >>> 0;
      }
    }
    expect(oggCrc32(sample)).toBe(expected >>> 0);
    // Empty buffer CRC is 0
    expect(oggCrc32(new Uint8Array(0))).toBe(0);
  });

  it('decodes Opus packet durations from TOC bytes and muxes valid Ogg Opus pages with verified CRCs', () => {
    // TOC byte: config=1 (SILK NB 20ms => 960 samples), stereo=0, c=0 (1 frame) => 0x08
    const pkt20ms = new Uint8Array([0x08, 0xaa, 0xbb, 0xcc, 0xdd]);
    expect(getOpusPacketSamples48k(pkt20ms)).toBe(960);

    // TOC byte: config=3 (SILK NB 60ms => 2880 samples), c=1 (2 frames) => (3 << 3) | 1 = 0x19
    const pkt120ms = new Uint8Array([0x19, 0x11, 0x22]);
    expect(getOpusPacketSamples48k(pkt120ms)).toBe(5760);

    // TOC byte: config=16 (CELT SWB 2.5ms => 120 samples), c=0 => 0x80
    expect(getOpusPacketSamples48k(new Uint8Array([0x80, 0x00]))).toBe(120);

    const ogg = muxOpusPacketsToOgg([pkt20ms, pkt20ms, pkt20ms], {
      channels: 1,
      inputSampleRate: 24000,
      preSkip: 312,
      serialNumber: 0x12345678,
      vendor: 'KotoStreamTest',
    });

    // Walk every Ogg page and verify capture pattern, sequence numbers, flags, headers, and CRC32
    const pages: Array<{
      headerType: number;
      granule: bigint;
      serial: number;
      seq: number;
      payload: Uint8Array;
    }> = [];

    let offset = 0;
    const view = new DataView(ogg.buffer, ogg.byteOffset, ogg.byteLength);
    while (offset < ogg.byteLength) {
      expect(String.fromCharCode(...ogg.subarray(offset, offset + 4))).toBe('OggS');
      expect(ogg[offset + 4]).toBe(0); // version 0
      const headerType = ogg[offset + 5];
      const granule = view.getBigInt64(offset + 6, true);
      const serial = view.getUint32(offset + 14, true);
      const seq = view.getUint32(offset + 18, true);
      const storedCrc = view.getUint32(offset + 22, true);
      const segCount = ogg[offset + 26];

      let payloadLen = 0;
      for (let s = 0; s < segCount; s++) {
        payloadLen += ogg[offset + 27 + s];
      }
      const pageLen = 27 + segCount + payloadLen;
      const pageCopy = ogg.slice(offset, offset + pageLen);
      pageCopy[22] = 0;
      pageCopy[23] = 0;
      pageCopy[24] = 0;
      pageCopy[25] = 0;
      expect(oggCrc32(pageCopy)).toBe(storedCrc);

      pages.push({
        headerType,
        granule,
        serial,
        seq,
        payload: ogg.subarray(offset + 27 + segCount, offset + pageLen),
      });
      offset += pageLen;
    }

    expect(pages.length).toBe(3);

    // Page 0: OpusHead with BOS (0x02)
    expect(pages[0].headerType).toBe(0x02);
    expect(pages[0].granule).toBe(0n);
    expect(pages[0].serial).toBe(0x12345678);
    expect(pages[0].seq).toBe(0);
    expect(String.fromCharCode(...pages[0].payload.subarray(0, 8))).toBe('OpusHead');
    expect(pages[0].payload[8]).toBe(1); // version 1
    expect(pages[0].payload[9]).toBe(1); // 1 channel
    const headView = new DataView(
      pages[0].payload.buffer,
      pages[0].payload.byteOffset,
      pages[0].payload.byteLength
    );
    expect(headView.getUint16(10, true)).toBe(312); // pre-skip
    expect(headView.getUint32(12, true)).toBe(24000); // input sample rate

    // Page 1: OpusTags
    expect(pages[1].headerType).toBe(0x00);
    expect(pages[1].granule).toBe(0n);
    expect(pages[1].seq).toBe(1);
    expect(String.fromCharCode(...pages[1].payload.subarray(0, 8))).toBe('OpusTags');
    expect(new TextDecoder().decode(pages[1].payload.subarray(12, 26))).toBe('KotoStreamTest');

    // Page 2: Audio packets with EOS (0x04) and granule = 3 * 960 = 2880
    expect(pages[2].headerType).toBe(0x04);
    expect(pages[2].granule).toBe(2880n);
    expect(pages[2].seq).toBe(2);
    expect(pages[2].payload.byteLength).toBe(pkt20ms.byteLength * 3);

    // Multi-page stream (> 50 packets): verify strictly monotonic sequences, granules, and single EOS at end
    const manyPackets = Array.from({ length: 120 }, () => pkt20ms);
    const multiOgg = muxOpusPacketsToOgg(manyPackets, {
      channels: 1,
      inputSampleRate: 48000,
      preSkip: 312,
      totalSamples48k: 120 * 960 - 500,
    });
    let mOff = 0;
    const mView = new DataView(multiOgg.buffer, multiOgg.byteOffset, multiOgg.byteLength);
    const mPages: Array<{ type: number; seq: number; granule: bigint }> = [];
    while (mOff < multiOgg.byteLength) {
      expect(String.fromCharCode(...multiOgg.subarray(mOff, mOff + 4))).toBe('OggS');
      const type = multiOgg[mOff + 5];
      const granule = mView.getBigInt64(mOff + 6, true);
      const seq = mView.getUint32(mOff + 18, true);
      const segs = multiOgg[mOff + 26];
      let pLen = 0;
      for (let s = 0; s < segs; s++) pLen += multiOgg[mOff + 27 + s];
      mPages.push({ type, seq, granule });
      mOff += 27 + segs + pLen;
    }
    expect(mPages.length).toBe(5); // OpusHead + OpusTags + 50 + 50 + 20 packets
    for (let i = 0; i < mPages.length; i++) {
      expect(mPages[i].seq).toBe(i);
      if (i >= 2) {
        expect(mPages[i].granule).toBeGreaterThan(mPages[i - 1].granule);
      }
      if (i < mPages.length - 1) {
        expect(mPages[i].type & 0x04).toBe(0);
      } else {
        expect(mPages[i].type & 0x04).toBe(0x04);
      }
    }
  });

  it('uses WebCodecs AudioEncoder + Ogg Opus fast path when available and falls back to WAV otherwise', async () => {
    const sr = 24000;
    const tone = makeSine(sr, 440, sr, 0.3);

    // 1. Default Node/Vitest environment (no WebCodecs) -> WAV fallback
    const wavResult = await encodeAudioCompact(tone, tone, sr);
    expect(wavResult.codec).toBe('wav');
    expect(wavResult.mimeType).toBe('audio/wav');
    expect(wavResult.durationSec).toBeCloseTo(1.0, 2);

    // 2. Mock WebCodecs AudioEncoder + AudioData -> Ogg Opus fast path
    class MockAudioData {
      public closed = false;
      public readonly numberOfFrames: number;
      constructor(init: { numberOfFrames: number }) {
        this.numberOfFrames = init.numberOfFrames;
      }
      close() {
        this.closed = true;
      }
    }

    class MockAudioEncoder {
      private outputCb: (chunk: { byteLength: number; copyTo: (dst: BufferSource) => void }) => void;
      private encodedFrames = 0;

      static async isConfigSupported() {
        return { supported: true };
      }

      constructor(init: {
        output: (chunk: { byteLength: number; copyTo: (dst: BufferSource) => void }) => void;
      }) {
        this.outputCb = init.output;
      }

      configure() {
        // noop
      }

      encode(data: MockAudioData) {
        this.encodedFrames += data.numberOfFrames;
      }

      async flush() {
        const packetCount = Math.max(1, Math.ceil(this.encodedFrames / 960));
        for (let i = 0; i < packetCount; i++) {
          const fakePacket = new Uint8Array([0x08, i & 0xff, 0x42, 0x99]);
          this.outputCb({
            byteLength: fakePacket.byteLength,
            copyTo(dst: BufferSource) {
              const target =
                dst instanceof Uint8Array
                  ? dst
                  : new Uint8Array(
                      ArrayBuffer.isView(dst) ? dst.buffer : dst,
                      ArrayBuffer.isView(dst) ? dst.byteOffset : 0,
                      ArrayBuffer.isView(dst) ? dst.byteLength : dst.byteLength
                    );
              target.set(fakePacket);
            },
          });
        }
      }

      close() {
        // noop
      }
    }

    (globalThis as Record<string, unknown>).AudioData = MockAudioData;
    (globalThis as Record<string, unknown>).AudioEncoder = MockAudioEncoder;

    const opusResult = await encodeAudioCompact(tone, tone, sr, { bitrateKbps: 48 });
    expect(opusResult.codec).toBe('opus');
    expect(opusResult.mimeType).toBe('audio/ogg; codecs=opus');
    expect(opusResult.durationSec).toBeCloseTo(1.0, 2);

    const oggBytes = base64ToUint8(opusResult.base64);
    expect(oggBytes).not.toBeNull();
    expect(String.fromCharCode(...oggBytes!.subarray(0, 4))).toBe('OggS');
    expect(oggBytes!.byteLength).toBe(opusResult.bytes);
    // Ogg Opus is dramatically smaller than 24kHz WAV (48,044 bytes)!
    expect(opusResult.bytes).toBeLessThan(wavResult.bytes / 10);
  });
});
