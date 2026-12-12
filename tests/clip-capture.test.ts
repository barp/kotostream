import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ClipCaptureController, type ClipCaptureHost } from '../src/content/overlay/ClipCaptureController';
import type { CaptureState, ExtensionMessage } from '../src/types';

class FakeVideo {
  public currentTime = 0;
  public duration = 120;
  public paused = true;
  public ended = false;
  public seeking = false;
  public readyState = 4;
  public playbackRate = 1;
  public preservesPitch = true;

  private listeners = new Map<string, Set<() => void>>();
  public onPlay?: () => void;
  public onSeek?: (target: number) => void;

  private _currentTime = 0;

  constructor() {
    Object.defineProperty(this, 'currentTime', {
      get: () => this._currentTime,
      set: (val: number) => {
        this._currentTime = val;
        if (this.onSeek) {
          this.onSeek(val);
        } else {
          this.dispatch('seeked');
        }
      },
      configurable: true,
    });
  }

  public setTimeRaw(val: number) {
    this._currentTime = val;
  }

  public addEventListener(evt: string, fn: () => void, opts?: { once?: boolean }) {
    if (!this.listeners.has(evt)) this.listeners.set(evt, new Set());
    if (opts?.once) {
      const wrapped = () => {
        this.removeEventListener(evt, wrapped);
        fn();
      };
      this.listeners.get(evt)!.add(wrapped);
    } else {
      this.listeners.get(evt)!.add(fn);
    }
  }

  public removeEventListener(evt: string, fn: () => void) {
    this.listeners.get(evt)?.delete(fn);
  }

  public dispatch(evt: string) {
    for (const fn of Array.from(this.listeners.get(evt) ?? [])) {
      fn();
    }
  }

  public async play(): Promise<void> {
    this.paused = false;
    this.onPlay?.();
  }

  public pause(): void {
    this.paused = true;
  }
}

describe('ClipCaptureController', () => {
  const originalChrome = (globalThis as unknown as { chrome?: unknown }).chrome;
  let sendMessageMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    sendMessageMock = vi.fn();
    (globalThis as unknown as { chrome?: unknown }).chrome = {
      runtime: {
        id: 'test-ext',
        sendMessage: sendMessageMock,
      },
    };
  });

  afterEach(() => {
    (globalThis as unknown as { chrome?: unknown }).chrome = originalChrome;
    vi.restoreAllMocks();
  });

  function makeHost(
    video: FakeVideo | null,
    captureState: CaptureState = { status: 'buffering', tabId: 1 }
  ): { host: ClipCaptureHost; syncCalls: Array<{ force: boolean; seeked: boolean }> } {
    const syncCalls: Array<{ force: boolean; seeked: boolean }> = [];
    const host: ClipCaptureHost = {
      getVideo: () => video as unknown as HTMLVideoElement | null,
      getCaptureState: () => captureState,
      emitVideoTimeSync: async (force, seeked) => {
        syncCalls.push({ force, seeked });
      },
      showToast: () => {},
    };
    return { host, syncCalls };
  }

  it('retries with a full seek when continuing from a mid-sentence pause misses coverage', async () => {
    const video = new FakeVideo();
    video.setTimeRaw(11.2);
    video.paused = true;

    let audioRequestCount = 0;
    const seekTargets: number[] = [];

    video.onSeek = (target) => {
      seekTargets.push(target);
      video.setTimeRaw(target);
      video.seeking = false;
      queueMicrotask(() => video.dispatch('seeked'));
    };

    video.onPlay = () => {
      // Simulate rapid playback to past targetEndSec
      setTimeout(() => {
        video.setTimeRaw(13.5);
        video.dispatch('timeupdate');
      }, 10);
    };

    sendMessageMock.mockImplementation(async (msg: ExtensionMessage) => {
      if (msg.type === 'REQUEST_RECENT_AUDIO') {
        audioRequestCount++;
        if (audioRequestCount === 1) {
          // Initial: paused mid-sentence with start covered -> triggers canContinueWithoutSeek
          return {
            audioBase64: 'PARTIAL_INITIAL',
            mimeType: 'audio/wav',
            durationSec: 1.2,
            coverage: { hasStart: true, hasEnd: false, coveredStartSec: 9.8, coveredEndSec: 11.2 },
          };
        }
        if (audioRequestCount === 2) {
          // Attempt 1 (continue without seek) lost start coverage
          return {
            audioBase64: 'SECOND_HALF_ONLY',
            mimeType: 'audio/wav',
            durationSec: 2.0,
            coverage: { hasStart: false, hasEnd: true, coveredStartSec: 11.1, coveredEndSec: 13.4 },
          };
        }
        // Attempt 2 (retry with seek) gets full coverage!
        return {
          audioBase64: 'FULL_SENTENCE_WAV',
          mimeType: 'audio/wav',
          durationSec: 3.3,
          coverage: { hasStart: true, hasEnd: true, coveredStartSec: 9.55, coveredEndSec: 13.4 },
        };
      }
      return { ok: true };
    });

    const { host } = makeHost(video);
    const controller = new ClipCaptureController(host);

    const res = await controller.fetchSentenceAudio(
      { startTimeSec: 10.0, endTimeSec: 13.0, durationMs: 3700 },
      false
    );

    expect(res?.audioBase64).toBe('FULL_SENTENCE_WAV');
    expect(audioRequestCount).toBe(3);
    // Retry sought before startTimeSec (10.0 - 0.45 = 9.55), then finally restored 11.2
    expect(seekTargets[0]).toBeCloseTo(9.55, 2);
    expect(video.currentTime).toBeCloseTo(11.2, 2);
  });

  it('reuses an in-flight capture when fetchSentenceAudio is called concurrently for the same cue', async () => {
    const video = new FakeVideo();
    video.setTimeRaw(50.0);
    video.paused = true;

    let audioRequestCount = 0;

    video.onSeek = (target) => {
      video.setTimeRaw(target);
      video.seeking = false;
      queueMicrotask(() => video.dispatch('seeked'));
    };
    video.onPlay = () => {
      setTimeout(() => {
        video.setTimeRaw(24.5);
        video.dispatch('timeupdate');
      }, 20);
    };

    sendMessageMock.mockImplementation(async (msg: ExtensionMessage) => {
      if (msg.type === 'REQUEST_RECENT_AUDIO') {
        audioRequestCount++;
        if (audioRequestCount === 1) {
          return {
            coverage: { hasStart: false, hasEnd: false, coveredStartSec: null, coveredEndSec: null },
          };
        }
        return {
          audioBase64: 'SHARED_CAPTURE_WAV',
          mimeType: 'audio/wav',
          durationSec: 4.1,
          coverage: { hasStart: true, hasEnd: true, coveredStartSec: 19.6, coveredEndSec: 24.4 },
        };
      }
      return { ok: true };
    });

    const { host } = makeHost(video);
    const controller = new ClipCaptureController(host);

    // Simulate user clicking Play Audio in popover, then immediately clicking Mine Card
    const p1 = controller.fetchSentenceAudio({ startTimeSec: 20.0, endTimeSec: 24.0, durationMs: 4700 }, false);
    await new Promise((r) => setTimeout(r, 5));
    const p2 = controller.fetchSentenceAudio({ startTimeSec: 20.0, endTimeSec: 24.0, durationMs: 4700 }, false);

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1?.audioBase64).toBe('SHARED_CAPTURE_WAV');
    expect(r2?.audioBase64).toBe('SHARED_CAPTURE_WAV');
  });

  it('clamps cue endTimeSec against video.duration so cues at episode end are not rejected', async () => {
    const video = new FakeVideo();
    video.duration = 100.0;
    video.setTimeRaw(100.0);

    let requestedEnd: number | undefined;
    sendMessageMock.mockImplementation(async (msg: ExtensionMessage) => {
      if (msg.type === 'REQUEST_RECENT_AUDIO') {
        requestedEnd = msg.endTimeSec;
        return {
          audioBase64: 'END_OF_EPISODE_WAV',
          mimeType: 'audio/wav',
          durationSec: 2.0,
          coverage: { hasStart: true, hasEnd: true, coveredStartSec: 97.8, coveredEndSec: 99.92 },
        };
      }
      return { ok: true };
    });

    const { host } = makeHost(video);
    const controller = new ClipCaptureController(host);

    // Subtitle cue extends 0.6s past the actual 100.0s video duration
    const res = await controller.fetchSentenceAudio(
      { startTimeSec: 98.0, endTimeSec: 100.6, durationMs: 3300 },
      false
    );

    expect(requestedEnd).toBe(100.0);
    expect(res?.audioBase64).toBe('END_OF_EPISODE_WAV');
  });

  it('waits until video.seeking becomes false before starting playback and keeps exact-range audio on slight tolerance miss', async () => {
    const video = new FakeVideo();
    video.setTimeRaw(60.0);
    video.paused = true;

    let playCalledWhileSeeking = false;

    video.onSeek = (target) => {
      video.setTimeRaw(target);
      video.seeking = true;
      video.readyState = 1;
      // Finish seeking after 160ms (> 100ms poll interval) to ensure pollId does NOT resolve prematurely
      setTimeout(() => {
        video.seeking = false;
        video.readyState = 4;
        video.dispatch('seeked');
      }, 160);
    };

    video.onPlay = () => {
      if (video.seeking) playCalledWhileSeeking = true;
      setTimeout(() => {
        video.setTimeRaw(33.5);
        video.dispatch('timeupdate');
      }, 10);
    };

    let reqs = 0;
    sendMessageMock.mockImplementation(async (msg: ExtensionMessage) => {
      if (msg.type === 'REQUEST_RECENT_AUDIO') {
        reqs++;
        if (reqs === 1) {
          return {
            coverage: { hasStart: false, hasEnd: false, coveredStartSec: null, coveredEndSec: null },
          };
        }
        // Slight keyframe tolerance miss on hasStart, but audioBase64 IS exact-range audio
        return {
          audioBase64: 'KEYFRAME_SNAPPED_WAV',
          mimeType: 'audio/wav',
          durationSec: 2.9,
          coverage: { hasStart: false, hasEnd: true, coveredStartSec: 30.25, coveredEndSec: 33.4 },
        };
      }
      return { ok: true };
    });

    const { host } = makeHost(video);
    const controller = new ClipCaptureController(host);

    const res = await controller.fetchSentenceAudio(
      { startTimeSec: 30.0, endTimeSec: 33.0, durationMs: 3700 },
      false
    );

    expect(playCalledWhileSeeking).toBe(false);
    expect(res?.audioBase64).toBe('KEYFRAME_SNAPPED_WAV');
  });

  it('temporarily captures at full volume when video is muted or quiet, then restores original mute/volume', async () => {
    const video = new FakeVideo() as FakeVideo & { muted: boolean; volume: number };
    video.setTimeRaw(40.0);
    video.paused = true;
    video.muted = true;
    video.volume = 0.2;

    let observedMutedDuringPlay: boolean | null = null;
    let observedVolumeDuringPlay: number | null = null;

    video.onSeek = (target) => {
      video.setTimeRaw(target);
      video.seeking = false;
      queueMicrotask(() => video.dispatch('seeked'));
    };

    video.onPlay = () => {
      observedMutedDuringPlay = video.muted;
      observedVolumeDuringPlay = video.volume;
      setTimeout(() => {
        video.setTimeRaw(13.5);
        video.dispatch('timeupdate');
      }, 10);
    };

    let reqs = 0;
    sendMessageMock.mockImplementation(async (msg: ExtensionMessage) => {
      if (msg.type === 'REQUEST_RECENT_AUDIO') {
        reqs++;
        if (reqs === 1) {
          return {
            coverage: { hasStart: false, hasEnd: false, coveredStartSec: null, coveredEndSec: null },
          };
        }
        return {
          audioBase64: 'FULL_SNR_WAV',
          mimeType: 'audio/wav',
          durationSec: 3.1,
          coverage: { hasStart: true, hasEnd: true, coveredStartSec: 9.6, coveredEndSec: 13.4 },
        };
      }
      return { ok: true };
    });

    const { host } = makeHost(video);
    const controller = new ClipCaptureController(host);

    const res = await controller.fetchSentenceAudio(
      { startTimeSec: 10.0, endTimeSec: 13.0, durationMs: 3600 },
      false
    );

    expect(res?.audioBase64).toBe('FULL_SNR_WAV');
    expect(observedMutedDuringPlay).toBe(false);
    expect(observedVolumeDuringPlay).toBe(1);
    expect(video.muted).toBe(true);
    expect(video.volume).toBeCloseTo(0.2, 4);
  });

  it('does not unmute video when offscreen fails to confirm speaker muting', async () => {
    const video = new FakeVideo() as FakeVideo & { muted: boolean; volume: number };
    video.setTimeRaw(40.0);
    video.paused = true;
    video.muted = true;
    video.volume = 0.1;

    let observedMutedDuringPlay: boolean | null = null;
    video.onSeek = (target) => {
      video.setTimeRaw(target);
      video.seeking = false;
      queueMicrotask(() => video.dispatch('seeked'));
    };
    video.onPlay = () => {
      observedMutedDuringPlay = video.muted;
      setTimeout(() => {
        video.setTimeRaw(13.5);
        video.dispatch('timeupdate');
      }, 10);
    };

    let reqs = 0;
    sendMessageMock.mockImplementation(async (msg: ExtensionMessage) => {
      if (msg.type === 'SET_CLIP_CAPTURE_MODE') {
        return { ok: false, muted: false };
      }
      if (msg.type === 'REQUEST_RECENT_AUDIO') {
        reqs++;
        if (reqs === 1) {
          return {
            coverage: { hasStart: false, hasEnd: false, coveredStartSec: null, coveredEndSec: null },
          };
        }
        return {
          audioBase64: 'SAFE_MUTED_WAV',
          mimeType: 'audio/wav',
          durationSec: 3.1,
          coverage: { hasStart: true, hasEnd: true, coveredStartSec: 9.6, coveredEndSec: 13.4 },
        };
      }
      return { ok: true };
    });

    const { host } = makeHost(video);
    const controller = new ClipCaptureController(host);

    await controller.fetchSentenceAudio({ startTimeSec: 10.0, endTimeSec: 13.0, durationMs: 3600 }, false);
    expect(observedMutedDuringPlay).toBe(true);
    expect(video.muted).toBe(true);
    expect(video.volume).toBeCloseTo(0.1, 4);
  });
});
