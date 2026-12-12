import type { CaptureState } from '../../types';
import { safeSendMessage } from './utils';

export interface AudioRangeRequest {
  startTimeSec?: number;
  endTimeSec?: number;
  durationMs: number;
}

export interface SentenceAudioResult {
  audioBase64?: string;
  mimeType?: string;
  durationSec?: number;
}

interface AudioCoverage {
  hasStart: boolean;
  hasEnd: boolean;
  coveredStartSec: number | null;
  coveredEndSec: number | null;
}

interface RecentAudioResp extends SentenceAudioResult {
  coverage?: AudioCoverage;
}

export interface ClipCaptureHost {
  getVideo: () => HTMLVideoElement | null;
  getCaptureState: () => CaptureState;
  emitVideoTimeSync: (force: boolean, seeked: boolean) => Promise<void> | void;
  showToast: (msg: string) => void;
  /** Optional zero-click local HTML5 <video> audio fallback when tabCapture is not armed */
  getLocalFallbackAudio?: (range: AudioRangeRequest) => SentenceAudioResult | null;
}

function hasFullCoverage(
  resp: RecentAudioResp | undefined,
  effectiveEndSec: number
): boolean {
  if (!resp?.audioBase64) return false;
  const cov = resp.coverage;
  if (!cov) return false;
  const hasEnd =
    cov.hasEnd ||
    (cov.coveredEndSec !== null && cov.coveredEndSec >= effectiveEndSec - 0.25);
  return Boolean(cov.hasStart && hasEnd);
}

/**
 * Extracts exact sentence audio clips from the offscreen 60-second 48 kHz Stereo PCM ring buffer.
 * If the user paused mid-sentence or seeked directly to a cue, silently captures the missing audio
 * at native 1x speed (bit-for-bit identical quality) while speakers are muted.
 */
export class ClipCaptureController {
  private host: ClipCaptureHost;
  public isCapturingClip = false;
  private activeCapturePromise: Promise<SentenceAudioResult | undefined> | null = null;
  private activeCaptureKey: string | null = null;

  constructor(host: ClipCaptureHost) {
    this.host = host;
  }

  private async awaitMatchingInflight(
    requestKey: string
  ): Promise<SentenceAudioResult | undefined> {
    while (this.activeCapturePromise) {
      const prevKey = this.activeCaptureKey;
      const inflight = await this.activeCapturePromise;
      if (prevKey === requestKey && inflight?.audioBase64) {
        return inflight;
      }
    }
    return undefined;
  }

  public async fetchSentenceAudio(
    range: AudioRangeRequest,
    showProgressToast = true
  ): Promise<SentenceAudioResult | undefined> {
    const video = this.host.getVideo();
    const videoDuration =
      video && Number.isFinite(video.duration) && video.duration > 0 ? video.duration : undefined;

    const rawStart = range.startTimeSec;
    const rawEnd = range.endTimeSec;
    const effectiveEndSec =
      rawStart !== undefined && rawEnd !== undefined && videoDuration !== undefined
        ? Math.min(rawEnd, videoDuration)
        : rawEnd;

    const rangeKnown =
      rawStart !== undefined &&
      effectiveEndSec !== undefined &&
      effectiveEndSec > rawStart;

    const requestKey = rangeKnown
      ? `${rawStart.toFixed(2)}:${effectiveEndSec.toFixed(2)}`
      : `recent:${range.durationMs}`;

    // Serialize concurrent callers (e.g. clicking Play Audio then immediately Mine Card)
    // using a helper loop so two requests can never both slip past the check during the IPC await.
    const reusedBefore = await this.awaitMatchingInflight(requestKey);
    if (reusedBefore) return reusedBefore;

    const initial = await safeSendMessage<RecentAudioResp>({
      type: 'REQUEST_RECENT_AUDIO',
      durationMs: range.durationMs,
      startTimeSec: rangeKnown ? rawStart : undefined,
      endTimeSec: rangeKnown ? effectiveEndSec : undefined,
    });

    // Re-check in case a sibling caller started a capture while REQUEST_RECENT_AUDIO was in flight
    const reusedAfter = await this.awaitMatchingInflight(requestKey);
    if (reusedAfter) return reusedAfter;

    const captureState = this.host.getCaptureState();
    const isBuffering =
      captureState.status === 'buffering' ||
      captureState.status === 'listening' ||
      captureState.status === 'transcribing';

    const initialMatchesRange =
      !rangeKnown || hasFullCoverage(initial, effectiveEndSec);

    // Instant 0ms return if buffer already covers the full sentence (or no cue timestamps exist)
    if (!isBuffering || !video || !rangeKnown || initialMatchesRange) {
      // Even when not buffering or partial, sliceRecentAudioWav only returns exact-range audio
      // overlapping [startTimeSec, endTimeSec], so returning initial preserves valid audio.
      if (initial?.audioBase64) return initial;
      if (!isBuffering && this.host.getLocalFallbackAudio) {
        const localAudio = this.host.getLocalFallbackAudio({
          durationMs: range.durationMs,
          startTimeSec: rangeKnown ? rawStart : undefined,
          endTimeSec: rangeKnown ? effectiveEndSec : undefined,
        });
        if (localAudio?.audioBase64) return localAudio;
      }
      return undefined;
    }

    const capturePromise = this.captureMissingSentenceAudio(
      rawStart,
      effectiveEndSec,
      range.durationMs,
      initial?.coverage,
      showProgressToast
    );
    this.activeCaptureKey = requestKey;
    this.activeCapturePromise = capturePromise;
    try {
      const captured = await capturePromise;
      return captured?.audioBase64
        ? captured
        : initial?.audioBase64
          ? initial
          : undefined;
    } finally {
      if (this.activeCapturePromise === capturePromise) {
        this.activeCapturePromise = null;
        this.activeCaptureKey = null;
      }
    }
  }

  private async seekVideoToStart(
    video: HTMLVideoElement,
    captureStartSec: number,
    startTimeSec: number
  ): Promise<boolean> {
    const landedOk = () =>
      video.currentTime <= startTimeSec + 0.15 &&
      video.currentTime >= Math.max(0, captureStartSec - 4.0);

    if (!video.seeking && Math.abs(video.currentTime - captureStartSec) < 0.05 && landedOk()) {
      return true;
    }

    return new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        video.removeEventListener('seeked', onSeeked);
        video.removeEventListener('canplay', onReady);
        globalThis.clearInterval(pollId);
        globalThis.clearTimeout(timeoutId);
        resolve(ok);
      };
      const onSeeked = () => {
        finish(landedOk());
      };
      const onReady = () => {
        if (!video.seeking && landedOk()) {
          finish(true);
        }
      };
      const pollId = globalThis.setInterval(() => {
        if (!video.seeking && video.readyState >= 2 && landedOk()) {
          finish(true);
        }
      }, 100);
      const timeoutId = globalThis.setTimeout(() => {
        finish(!video.seeking && landedOk());
      }, 5000);
      video.addEventListener('seeked', onSeeked);
      video.addEventListener('canplay', onReady);
      try {
        video.currentTime = captureStartSec;
      } catch {
        finish(false);
      }
    });
  }

  private async playAndCollectRange(
    video: HTMLVideoElement,
    startTimeSec: number,
    endTimeSec: number,
    durationMs: number,
    needSeek: boolean,
    savedTime: number,
    showProgressToast: boolean
  ): Promise<RecentAudioResp | undefined> {
    const maxDuration =
      Number.isFinite(video.duration) && video.duration > 0 ? video.duration : endTimeSec + 0.45;
    const targetEndSec = Math.min(maxDuration, endTimeSec + 0.4);
    const captureStartSec = needSeek ? Math.max(0, startTimeSec - 0.45) : savedTime;

    if (needSeek) {
      const landed = await this.seekVideoToStart(video, captureStartSec, startTimeSec);
      if (!landed) {
        if (showProgressToast) {
          this.host.showToast('Could not jump back to the sentence start — audio skipped.');
        }
        return undefined;
      }
    }

    if (video.playbackRate !== 1) {
      try {
        video.playbackRate = 1;
      } catch {
        // ignore
      }
    }

    const actualRate = video.playbackRate || 1;
    const unpitched = actualRate > 1.05 && video.preservesPitch === false;

    if (Math.abs(actualRate - 1) > 0.05 || unpitched) {
      await safeSendMessage({
        type: 'SET_CLIP_CAPTURE_MODE',
        active: true,
        playbackRate: actualRate,
        unpitched,
        startNewSegment: false,
      });
    }

    // Sync exact post-seek timestamp and isolate a fresh segment BEFORE starting playback
    await this.host.emitVideoTimeSync(true, needSeek);

    try {
      await video.play();
    } catch {
      return undefined;
    }

    await this.host.emitVideoTimeSync(true, false);

    const spanSec = Math.max(0.25, targetEndSec - Math.min(video.currentTime, captureStartSec));
    const timeoutMs = Math.min(25000, Math.max(5000, (spanSec / actualRate) * 1000 + 5000));

    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearInterval(pollId);
        clearTimeout(timeoutId);
        video.removeEventListener('timeupdate', check);
        video.removeEventListener('ended', finish);
        resolve();
      };
      const check = () => {
        void this.host.emitVideoTimeSync(false, false);
        if (video.currentTime >= targetEndSec || video.ended) {
          finish();
        }
      };
      video.addEventListener('timeupdate', check);
      video.addEventListener('ended', finish, { once: true });
      const pollId = globalThis.setInterval(check, 40);
      const timeoutId = globalThis.setTimeout(finish, timeoutMs);
    });

    // Pause at targetEndSec and wait ~150ms so Chrome's audio pipeline tail flushes into audioRing
    video.pause();
    await this.host.emitVideoTimeSync(true, false);
    await new Promise<void>((r) => setTimeout(r, 150));

    return safeSendMessage<RecentAudioResp>({
      type: 'REQUEST_RECENT_AUDIO',
      durationMs,
      startTimeSec,
      endTimeSec,
    });
  }

  private async captureMissingSentenceAudio(
    startTimeSec: number,
    endTimeSec: number,
    durationMs: number,
    coverage?: AudioCoverage,
    showProgressToast = true
  ): Promise<SentenceAudioResult | undefined> {
    const video = this.host.getVideo();
    if (!video) return undefined;

    const wasPaused = video.paused;
    const savedTime = video.currentTime;
    const savedRate = video.playbackRate || 1;
    const savedPreservesPitch = video.preservesPitch ?? true;
    const hasVolumeProps =
      typeof video.muted === 'boolean' && typeof video.volume === 'number';
    const savedMuted = hasVolumeProps ? video.muted : false;
    const savedVolume = hasVolumeProps ? video.volume : 1;

    const maxDuration =
      Number.isFinite(video.duration) && video.duration > 0 ? video.duration : endTimeSec + 0.45;
    const targetEndSec = Math.min(maxDuration, endTimeSec + 0.4);

    const canContinueWithoutSeek =
      Boolean(coverage?.hasStart) &&
      coverage?.coveredEndSec !== null &&
      coverage?.coveredEndSec !== undefined &&
      savedTime >= startTimeSec - 0.15 &&
      savedTime <= targetEndSec &&
      coverage.coveredEndSec >= savedTime - 0.65;

    this.isCapturingClip = true;
    if (showProgressToast) {
      this.host.showToast('Capturing full sentence audio…');
    }

    let result: RecentAudioResp | undefined;

    try {
      const muteResp = await safeSendMessage<{ ok?: boolean; muted?: boolean }>({
        type: 'SET_CLIP_CAPTURE_MODE',
        active: true,
        playbackRate: 1,
        unpitched: false,
        startNewSegment: false,
      });

      const speakerMuteConfirmed = muteResp?.ok === true && muteResp?.muted !== false;

      // Allow offscreen speaker passthrough ramp (18ms) + playback hardware quantum to hit exact 0
      await new Promise<void>((r) => setTimeout(r, 45));

      // Only unmute/boost very quiet or muted videos when offscreen confirmed speaker muting,
      // preventing any risk of blasting speakers or triggering site volume OSD unnecessarily.
      if (speakerMuteConfirmed && hasVolumeProps && (savedMuted || savedVolume < 0.25)) {
        try {
          video.muted = false;
          video.volume = 1;
        } catch {
          // ignore
        }
      }

      const firstNeedSeek = !canContinueWithoutSeek;
      const attempt1 = await this.playAndCollectRange(
        video,
        startTimeSec,
        endTimeSec,
        durationMs,
        firstNeedSeek,
        savedTime,
        showProgressToast
      );

      if (hasFullCoverage(attempt1, endTimeSec)) {
        result = attempt1;
      } else if (!firstNeedSeek) {
        // Continuing from the pause point did not yield full coverage (e.g. ring eviction or
        // sync drift); retry cleanly from just before the sentence start while speakers stay muted.
        const attempt2 = await this.playAndCollectRange(
          video,
          startTimeSec,
          endTimeSec,
          durationMs,
          true,
          savedTime,
          showProgressToast
        );
        result = attempt2?.audioBase64 ? attempt2 : attempt1;
      } else {
        // Keep exact-range audio even if coverage missed tolerance by a hair (e.g. keyframe snap)
        result = attempt1?.audioBase64 ? attempt1 : undefined;
      }
    } finally {
      // Guarantee video is paused before restoring volume/seek/speakers even if capture aborted mid-play
      if (wasPaused && !video.paused) {
        try {
          video.pause();
        } catch {
          // ignore
        }
      }

      try {
        video.playbackRate = savedRate;
        video.preservesPitch = savedPreservesPitch;
        if (hasVolumeProps) {
          video.muted = savedMuted;
          video.volume = savedVolume;
        }
      } catch {
        // ignore
      }

      const movedPlayhead = Math.abs(video.currentTime - savedTime) > 0.05;
      if (movedPlayhead) {
        await new Promise<void>((resolve) => {
          let done = false;
          const finish = () => {
            if (done) return;
            done = true;
            video.removeEventListener('seeked', finish);
            globalThis.clearTimeout(timer);
            resolve();
          };
          video.addEventListener('seeked', finish, { once: true });
          const timer = globalThis.setTimeout(finish, 220);
          try {
            video.currentTime = savedTime;
          } catch {
            finish();
          }
        });
      }

      // Brief settle so any seek decoder flush finishes silently before speaker passthrough ramps back in
      await new Promise<void>((r) => setTimeout(r, 35));

      await safeSendMessage({
        type: 'SET_CLIP_CAPTURE_MODE',
        active: false,
      });

      if (!wasPaused) {
        void video.play().catch(() => {});
      }

      this.isCapturingClip = false;
      await this.host.emitVideoTimeSync(true, movedPlayhead);
    }

    return result?.audioBase64 ? result : undefined;
  }
}
