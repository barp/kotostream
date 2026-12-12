import {
  TimestampedAudioRing,
  encodeWav,
  masterSentenceAudioPcm,
  uint8ToBase64,
} from './audio-dsp';

export interface DirectAudioExtractOptions {
  durationMs: number;
  startTimeSec?: number;
  endTimeSec?: number;
}

export interface DirectAudioExtractResult {
  audioBase64: string;
  mimeType: string;
  durationSec: number;
  exactRange: boolean;
}

interface WorkletChunkMessage {
  type: 'chunk';
  stereoBuf: ArrayBuffer;
  monoBuf: ArrayBuffer;
  frameCount: number;
  rms: number;
  samplePosition: number;
  discontinuous: boolean;
}

/**
 * Interleaves left & right normalized Float32 channels into 16-bit signed PCM.
 */
export function interleaveFloat32ToInt16(left: Float32Array, right: Float32Array): Int16Array {
  const len = Math.min(left.length, right.length);
  const out = new Int16Array(len * 2);
  for (let i = 0; i < len; i++) {
    const l = Math.max(-1, Math.min(1, left[i]));
    const r = Math.max(-1, Math.min(1, right[i]));
    out[i * 2] = l < 0 ? Math.round(l * 32768) : Math.round(l * 32767);
    out[i * 2 + 1] = r < 0 ? Math.round(r * 32768) : Math.round(r * 32767);
  }
  return out;
}

/**
 * Returns true when both channels are effectively pure digital zero (e.g. Widevine DRM
 * protected streams where captureStream() produces silent audio frames).
 */
export function isSilentPcmBlock(left: Float32Array, right?: Float32Array): boolean {
  const threshold = 1e-5;
  for (let i = 0; i < left.length; i += 4) {
    if (Math.abs(left[i]) > threshold) return false;
  }
  if (right && right !== left) {
    for (let i = 0; i < right.length; i += 4) {
      if (Math.abs(right[i]) > threshold) return false;
    }
  }
  return true;
}

type CapturableVideo = HTMLVideoElement & {
  captureStream?: () => MediaStream;
  mozCaptureStream?: () => MediaStream;
};

/**
 * Automatic, zero-click HTML5 <video> audio ring buffer for non-DRM sites (YouTube,
 * local files, generic HTML5 video).
 *
 * Uses `video.captureStream()` -> `AudioContext` + `AudioWorkletNode` (`kotostream-capture-processor`)
 * -> zero-gain sink so speaker playback is never muted or doubled, runs off the main thread
 * without deprecated ScriptProcessorNode warnings, and requires NO Chrome `tabCapture` click.
 *
 * On DRM-protected streams (Netflix, Prime Video), `captureStream()` either throws or
 * emits pure digital silence; this class detects that within ~2.5s of playback and
 * automatically detaches cleanly with zero ongoing CPU cost.
 */
export class DirectVideoAudioBuffer {
  private video: HTMLVideoElement | null = null;
  private audioCtx: AudioContext | null = null;
  private stream: MediaStream | null = null;
  private sourceNode: MediaStreamAudioSourceNode | null = null;
  private workletNode: AudioWorkletNode | null = null;
  private muteGain: GainNode | null = null;
  private ring: TimestampedAudioRing | null = null;
  private sampleRate = 48000;
  private active = false;
  private attaching = false;
  private attachSeq = 0;
  private drmBlocked = false;
  private hasHeardSignal = false;
  private silentPlayingSec = 0;
  private lastKnownVideoTime = 0;
  private readonly maxBufferSec: number;

  constructor(maxBufferSec = 45) {
    this.maxBufferSec = maxBufferSec;
  }

  get isActive(): boolean {
    return this.active;
  }

  get isDrmBlocked(): boolean {
    return this.drmBlocked;
  }

  get hasAudioSignal(): boolean {
    return this.hasHeardSignal;
  }

  /**
   * Attaches to a <video> element if not already attached and not DRM-blocked.
   * Safe to call repeatedly (e.g. on `play` events).
   */
  attach(video: HTMLVideoElement): boolean {
    if (this.video === video && (this.active || this.attaching)) {
      if (this.audioCtx?.state === 'suspended') {
        void this.audioCtx.resume().catch(() => {});
      }
      return true;
    }
    if (this.video === video && this.drmBlocked) {
      return false;
    }

    this.detach();
    this.video = video;
    this.drmBlocked = false;
    this.hasHeardSignal = false;
    this.silentPlayingSec = 0;

    if (
      typeof window === 'undefined' ||
      typeof AudioContext === 'undefined' ||
      typeof AudioWorkletNode === 'undefined'
    ) {
      return false;
    }

    const capturable = video as CapturableVideo;
    const captureFn =
      typeof capturable.captureStream === 'function'
        ? () => capturable.captureStream!()
        : typeof capturable.mozCaptureStream === 'function'
          ? () => capturable.mozCaptureStream!()
          : null;

    if (!captureFn) {
      return false;
    }

    const workletUrl =
      typeof chrome !== 'undefined' && typeof chrome.runtime?.getURL === 'function'
        ? chrome.runtime.getURL('capture-worklet.js')
        : null;
    if (!workletUrl) {
      return false;
    }

    try {
      const stream = captureFn();
      const audioTracks = stream.getAudioTracks();
      if (!audioTracks || audioTracks.length === 0) {
        // Video metadata/tracks may not be ready yet; keep drmBlocked=false so next play retries
        return false;
      }

      const audioOnlyStream = new MediaStream(audioTracks);
      const audioCtx = new AudioContext();
      if (!audioCtx.audioWorklet) {
        void audioCtx.close().catch(() => {});
        return false;
      }

      const mySeq = ++this.attachSeq;
      this.attaching = true;
      this.stream = audioOnlyStream;
      this.audioCtx = audioCtx;
      this.sampleRate = audioCtx.sampleRate || 48000;
      this.ring = new TimestampedAudioRing(this.maxBufferSec, this.sampleRate, 2);
      this.lastKnownVideoTime = video.currentTime || 0;

      void this.connectWorkletAsync(mySeq, video, audioCtx, audioOnlyStream, workletUrl);
      return true;
    } catch {
      // SecurityError (DRM / cross-origin tainted media) -> mark blocked for this video element
      this.drmBlocked = true;
      this.teardownAudioGraph();
      return false;
    }
  }

  private async connectWorkletAsync(
    seq: number,
    video: HTMLVideoElement,
    audioCtx: AudioContext,
    audioOnlyStream: MediaStream,
    workletUrl: string
  ): Promise<void> {
    try {
      await audioCtx.audioWorklet.addModule(workletUrl);
      if (seq !== this.attachSeq || this.video !== video) {
        // Detached or re-attached while module was loading
        void audioCtx.close().catch(() => {});
        return;
      }

      const sourceNode = audioCtx.createMediaStreamSource(audioOnlyStream);
      const workletNode = new AudioWorkletNode(audioCtx, 'kotostream-capture-processor', {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [2],
        channelCount: 2,
        channelCountMode: 'explicit',
      });
      const muteGain = audioCtx.createGain();
      muteGain.gain.value = 0;

      workletNode.port.onmessage = (event: MessageEvent<WorkletChunkMessage>) => {
        if (!this.active || !this.video || !this.ring) return;
        const msg = event.data;
        if (!msg || msg.type !== 'chunk' || !msg.stereoBuf) return;

        const vid = this.video;
        if (vid.paused || vid.ended || vid.seeking) return;

        const stereo = new Int16Array(msg.stereoBuf);
        const frameCount = msg.frameCount || Math.floor(stereo.length / 2);
        if (frameCount <= 0) return;

        const blockDurationSec = frameCount / this.sampleRate;
        const nowVideoSec = vid.currentTime;

        // Detect seeks/jumps so ring stays cleanly aligned
        if (
          this.lastKnownVideoTime > 0 &&
          Math.abs(nowVideoSec - this.lastKnownVideoTime) > 3.0
        ) {
          this.ring.clear();
        }
        this.lastKnownVideoTime = nowVideoSec;

        const rms = typeof msg.rms === 'number' && Number.isFinite(msg.rms) ? msg.rms : 0;
        if (rms > 1e-5) {
          this.hasHeardSignal = true;
          this.silentPlayingSec = 0;
        } else if (!this.hasHeardSignal && !vid.muted && vid.volume > 0.05) {
          this.silentPlayingSec += blockDurationSec;
          if (this.silentPlayingSec >= 2.5) {
            // Widevine/EME protected stream emits pure zero frames — detach cleanly
            this.drmBlocked = true;
            this.teardownAudioGraph();
            return;
          }
        }

        const startSec = Math.max(0, nowVideoSec - blockDurationSec);
        this.ring.push(stereo, startSec, nowVideoSec, { contiguous: !msg.discontinuous });
      };

      sourceNode.connect(workletNode);
      workletNode.connect(muteGain);
      muteGain.connect(audioCtx.destination);

      this.sourceNode = sourceNode;
      this.workletNode = workletNode;
      this.muteGain = muteGain;
      this.attaching = false;
      this.active = true;

      if (audioCtx.state === 'suspended') {
        void audioCtx.resume().catch(() => {});
      }
    } catch {
      if (seq === this.attachSeq) {
        this.attaching = false;
        this.drmBlocked = true;
        this.teardownAudioGraph();
      } else {
        void audioCtx.close().catch(() => {});
      }
    }
  }

  private teardownAudioGraph(): void {
    this.active = false;
    this.attaching = false;
    try {
      if (this.workletNode) {
        this.workletNode.port.onmessage = null;
        this.workletNode.port.postMessage({ type: 'stop' });
        this.workletNode.disconnect();
      }
    } catch {
      // ignore
    }
    try {
      this.sourceNode?.disconnect();
    } catch {
      // ignore
    }
    try {
      this.muteGain?.disconnect();
    } catch {
      // ignore
    }
    try {
      if (this.audioCtx && this.audioCtx.state !== 'closed') {
        void this.audioCtx.close().catch(() => {});
      }
    } catch {
      // ignore
    }
    this.workletNode = null;
    this.sourceNode = null;
    this.muteGain = null;
    this.audioCtx = null;
    this.stream = null;
  }

  detach(): void {
    this.attachSeq++;
    this.teardownAudioGraph();
    this.ring?.clear();
    this.ring = null;
    this.video = null;
    this.hasHeardSignal = false;
    this.silentPlayingSec = 0;
    this.lastKnownVideoTime = 0;
  }

  clearBuffer(): void {
    this.ring?.clear();
  }

  /**
   * Extracts a mastered 16-bit stereo WAV clip matching either an exact subtitle
   * `[startTimeSec, endTimeSec]` range or the most recent `durationMs` window.
   */
  extractAudio(opts: DirectAudioExtractOptions): DirectAudioExtractResult | null {
    if (!this.ring || !this.hasHeardSignal) return null;

    let samples: Int16Array | null = null;
    let spliceOffsets: number[] = [];
    let exactRange = false;

    if (
      typeof opts.startTimeSec === 'number' &&
      typeof opts.endTimeSec === 'number' &&
      Number.isFinite(opts.startTimeSec) &&
      Number.isFinite(opts.endTimeSec) &&
      opts.endTimeSec > opts.startTimeSec
    ) {
      const detailed = this.ring.sliceByTimeRangeDetailed(opts.startTimeSec, opts.endTimeSec);
      if (detailed && detailed.samples.length >= Math.floor(this.sampleRate * 2 * 0.15)) {
        samples = detailed.samples;
        spliceOffsets = detailed.spliceOffsets;
        exactRange = true;
      } else {
        samples = this.ring.sliceRecent(opts.durationMs);
      }
    } else {
      samples = this.ring.sliceRecent(opts.durationMs);
    }

    if (!samples || samples.length < Math.floor(this.sampleRate * 2 * 0.1)) {
      return null;
    }

    let maxAbs = 0;
    for (let i = 0; i < samples.length; i += 4) {
      const a = Math.abs(samples[i]);
      if (a > maxAbs) maxAbs = a;
    }
    if (maxAbs < 8) return null;

    const mastered = masterSentenceAudioPcm(samples, this.sampleRate, 2, { spliceOffsets });
    const wavBytes = encodeWav(mastered, this.sampleRate, 2);
    const frameCount = Math.floor(mastered.length / 2);
    return {
      audioBase64: uint8ToBase64(wavBytes),
      mimeType: 'audio/wav',
      durationSec: Number((frameCount / this.sampleRate).toFixed(2)),
      exactRange,
    };
  }
}
