import { describe, expect, it } from 'vitest';
import { DirectVideoAudioBuffer, isSilentPcmBlock } from '../src/core/direct-audio-buffer';
import { ClipCaptureController } from '../src/content/overlay/ClipCaptureController';

describe('DirectVideoAudioBuffer & isSilentPcmBlock', () => {
  it('identifies pure digital silence vs real audio signal', () => {
    const zeros = new Float32Array(2048);
    expect(isSilentPcmBlock(zeros, zeros)).toBe(true);

    const signal = new Float32Array(2048);
    signal[100] = 0.08;
    expect(isSilentPcmBlock(signal, zeros)).toBe(false);
    expect(isSilentPcmBlock(zeros, signal)).toBe(false);
  });

  it('gracefully handles missing browser AudioContext / captureStream in non-DOM environments', () => {
    const buf = new DirectVideoAudioBuffer(30);
    const fakeVideo = {} as HTMLVideoElement;
    expect(buf.attach(fakeVideo)).toBe(false);
    expect(buf.isActive).toBe(false);
    expect(buf.extractAudio({ durationMs: 3000 })).toBeNull();
    buf.detach();
  });

  it('ClipCaptureController falls back to local direct audio when tabCapture is idle', async () => {
    const fallbackAudio = {
      audioBase64: 'UklGRiQAAABXQVZFZm10IBAAAAABAAEA',
      mimeType: 'audio/wav',
      durationSec: 2.4,
    };

    const controller = new ClipCaptureController({
      getVideo: () => null,
      getCaptureState: () => ({ status: 'idle' }),
      emitVideoTimeSync: () => {},
      showToast: () => {},
      getLocalFallbackAudio: () => fallbackAudio,
    });

    const result = await controller.fetchSentenceAudio(
      { startTimeSec: 10, endTimeSec: 12.4, durationMs: 2400 },
      false
    );
    expect(result).toEqual(fallbackAudio);
  });
});
