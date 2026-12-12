import type { ExtensionMessage, SttSettings } from '../types';
import { RmsEnvelopeRing } from '../core/acoustic-sync';
import {
  type AudioRangeCoverage,
  ContiguousMediaClock,
  TARGET_SAMPLE_RATE,
  TimestampedAudioRing,
  encodeWav,
  masterSentenceAudioPcm,
  resampleTo16k,
  trimSilencePcm,
  uint8ToBase64,
} from '../core/audio-dsp';
import {
  EpisodeDialogueRecorder,
  buildCondensedAudioFromCues,
} from '../core/condensed-audio';

const RING_BUFFER_SECONDS = 60;
const DEFAULT_PIPELINE_LATENCY_SEC = 0.075;
const GAIN_RAMP_SEC = 0.018;
const PRESCAN_CHUNK_EPISODE_SEC = 30;
const PRESCAN_MIN_RMS = 0.0018;

let mediaStream: MediaStream | null = null;
let audioContext: AudioContext | null = null;
let sourceNode: MediaStreamAudioSourceNode | null = null;
let workletNode: AudioWorkletNode | null = null;
let passthroughGain: GainNode | null = null;
let muteGain: GainNode | null = null;
let captureSessionId = 0;

let currentTabId: number | null = null;
let currentSettings: SttSettings | null = null;
let captureMode: 'live_stt' | 'buffer_only' | 'prescan' = 'buffer_only';
let isCapturing = false;

// 60-second timestamped native-rate stereo PCM ring buffer for studio-quality Migaku-style sentence audio mining
let audioRing = new TimestampedAudioRing(RING_BUFFER_SECONDS, 48000, 2);
const rmsRing = new RmsEnvelopeRing(3000);
const dialogueRecorder = new EpisodeDialogueRecorder();
const mediaClock = new ContiguousMediaClock();

let videoSyncReceived = false;
let videoSyncTimeSec = 0;
let videoSyncWallMs = 0;
let videoSyncPlaying = false;
let videoSyncPlaybackRate = 1;
let videoPausedAtWallMs = 0;
let consecutiveSilentFrames = 0;
let clipCaptureActive = false;

// Live STT chunk state
let pcmBuffers: Float32Array[] = [];
let chunkStartedAt = 0;
let speechDetectedInChunk = false;
let chunkFirstSpeechAt = 0;
let lastSpeechSeenAt = 0;
let previousChunkLastSpeechAt = 0;
let peakRmsInChunk = 0;
let silenceSince: number | null = null;

// High-speed silent episode pre-scan state
let prescanBuffers: Float32Array[] = [];
let prescanSampleCount = 0;
let prescanPeakRms = 0;
let prescanChunkStartSec: number | null = null;
let prescanLastVideoTimeSec = 0;
let prescanPlaybackRate = 4;
let prescanPlaying = false;
let prescanChunkIndex = 0;

function resetVideoSyncState() {
  videoSyncReceived = false;
  videoSyncTimeSec = 0;
  videoSyncWallMs = 0;
  videoSyncPlaying = false;
  videoSyncPlaybackRate = 1;
  videoPausedAtWallMs = 0;
  consecutiveSilentFrames = 0;
  clipCaptureActive = false;
  mediaClock.reset();
}

function getPipelineLatencySec(): number {
  if (!audioContext) return DEFAULT_PIPELINE_LATENCY_SEC;
  const base =
    typeof audioContext.baseLatency === 'number' && Number.isFinite(audioContext.baseLatency)
      ? audioContext.baseLatency
      : 0;
  // AudioWorkletNode taps upstream of destination (never traverses DAC/Bluetooth outputLatency).
  // Combine measured Web Audio render latency with worklet chunk (~21ms) + tabCapture overhead (~18ms).
  const measured = base + 0.04;
  return Math.max(0.035, Math.min(0.18, base > 0 ? measured : DEFAULT_PIPELINE_LATENCY_SEC));
}

/**
 * Click-free speaker passthrough gain transition using Web Audio automation.
 * Reads/holds the current automated value BEFORE cancelling scheduled events so rapid mute/unmute
 * toggles never snap back to a stale pre-ramp value.
 */
function setPassthroughVolume(targetGain: number, immediate = false) {
  if (!passthroughGain || !audioContext) return;
  const now = audioContext.currentTime;
  const param = passthroughGain.gain;
  try {
    if (immediate) {
      param.cancelScheduledValues(now);
      param.setValueAtTime(targetGain, now);
      return;
    }
    if (typeof param.cancelAndHoldAtTime === 'function') {
      param.cancelAndHoldAtTime(now);
    } else {
      const currentVal = param.value;
      param.cancelScheduledValues(now);
      param.setValueAtTime(currentVal, now);
    }
    param.linearRampToValueAtTime(targetGain, now + GAIN_RAMP_SEC);
  } catch {
    param.value = targetGain;
  }
}

/**
 * Slices exact sentence audio from the 60-second timestamped ring buffer and applies the
 * studio mastering pass (DC removal, splice smoothing, surgical de-clicking, conservative
 * dialogue leveling, and raised-cosine click-free fades) before WAV encoding.
 */
function sliceRecentAudioWav(
  requestedDurationMs = 4500,
  startTimeSec?: number,
  endTimeSec?: number
): {
  audioBase64?: string;
  mimeType?: string;
  durationSec?: number;
  coverage?: AudioRangeCoverage;
} {
  const hasRange =
    startTimeSec !== undefined &&
    endTimeSec !== undefined &&
    Number.isFinite(startTimeSec) &&
    Number.isFinite(endTimeSec) &&
    endTimeSec > startTimeSec;

  let rawSliced: Int16Array | null = null;
  let spliceOffsets: number[] = [];
  let coverage: AudioRangeCoverage | undefined;

  if (hasRange) {
    coverage = audioRing.getCoverage(startTimeSec, endTimeSec, 0.2);
    const detailed = audioRing.sliceByTimeRangeDetailed(startTimeSec, endTimeSec, 0.25, 0.25);
    if (!detailed) {
      // Exact window unavailable in the ring — return the coverage report only so the
      // overlay silently re-captures this cue instead of attaching unrelated audio.
      return { coverage };
    }
    rawSliced = detailed.samples;
    spliceOffsets = detailed.spliceOffsets;
  } else {
    rawSliced = audioRing.sliceRecent(requestedDurationMs);
  }

  const samplesPerSec = audioRing.sampleRate * audioRing.numChannels;
  const minDurationSec = hasRange ? 0.1 : 0.25;
  if (!rawSliced || rawSliced.length < samplesPerSec * minDurationSec) {
    return { coverage };
  }

  const mastered = masterSentenceAudioPcm(rawSliced, audioRing.sampleRate, audioRing.numChannels, {
    spliceOffsets,
    fadeInMs: 12,
    fadeOutMs: 18,
    removeDc: true,
    declick: true,
    normalize: true,
  });

  const wavBytes = encodeWav(mastered, audioRing.sampleRate, audioRing.numChannels);
  return {
    audioBase64: uint8ToBase64(wavBytes),
    mimeType: 'audio/wav',
    durationSec: Math.round((mastered.length / samplesPerSec) * 10) / 10,
    coverage,
  };
}

function resetChunkState() {
  pcmBuffers = [];
  chunkStartedAt = Date.now();
  speechDetectedInChunk = false;
  chunkFirstSpeechAt = 0;
  peakRmsInChunk = 0;
  silenceSince = null;
}

function resetPrescanState(playbackRate = 4) {
  prescanBuffers = [];
  prescanSampleCount = 0;
  prescanPeakRms = 0;
  prescanChunkStartSec = null;
  prescanLastVideoTimeSec = 0;
  prescanPlaybackRate = Math.max(1, playbackRate);
  prescanPlaying = false;
  prescanChunkIndex = 0;
}

function flushPrescanChunk(overrideEndSec?: number) {
  if (!isCapturing || captureMode !== 'prescan' || currentTabId === null || !audioContext) return;
  if (prescanBuffers.length === 0 || prescanSampleCount === 0) return;

  const rate = Math.max(1, prescanPlaybackRate);
  const nominalEffectiveRate = audioContext.sampleRate / rate;
  const nominalDurationSec = prescanSampleCount / nominalEffectiveRate;
  const startSec = prescanChunkStartSec ?? Math.max(0, prescanLastVideoTimeSec - nominalDurationSec);
  const endSec =
    overrideEndSec !== undefined && overrideEndSec > startSec
      ? overrideEndSec
      : startSec + nominalDurationSec;

  const capturedBuffers = prescanBuffers;
  const peakRms = prescanPeakRms;
  const idx = prescanChunkIndex++;

  prescanBuffers = [];
  prescanSampleCount = 0;
  prescanPeakRms = 0;
  prescanChunkStartSec = endSec;

  // Skip near-silent chunks (< 0.4s or pure silence) to save API cost & prevent Whisper hallucinations
  if (nominalDurationSec < 0.4 || peakRms < PRESCAN_MIN_RMS) {
    return;
  }

  // Restore 1x speed & original pitch by Lanczos-3 resampling from (sampleRate / playbackRate) -> 16 kHz
  const pcm16 = resampleTo16k(capturedBuffers, nominalEffectiveRate);
  if (pcm16.length < TARGET_SAMPLE_RATE * 0.3) return;

  const wavBytes = encodeWav(pcm16, TARGET_SAMPLE_RATE);
  const audioBase64 = uint8ToBase64(wavBytes);

  chrome.runtime
    .sendMessage({
      type: 'OFFSCREEN_PRESCAN_CHUNK',
      tabId: currentTabId,
      audioBase64,
      mimeType: 'audio/wav',
      chunkStartSec: startSec,
      chunkEndSec: endSec,
      chunkIndex: idx,
      rms: peakRms,
    } satisfies ExtensionMessage)
    .catch(() => {});
}

function flushChunkForLiveStt() {
  if (!isCapturing || captureMode !== 'live_stt' || currentTabId === null || !audioContext) return;

  const hadSpeech = speechDetectedInChunk;
  const rms = peakRmsInChunk;
  const durationMs = Date.now() - chunkStartedAt;
  const capturedBuffers = pcmBuffers;
  const sampleRate = audioContext.sampleRate;
  const silenceGapMs =
    hadSpeech && previousChunkLastSpeechAt > 0 && chunkFirstSpeechAt > 0
      ? Math.max(0, chunkFirstSpeechAt - previousChunkLastSpeechAt)
      : 0;

  if (hadSpeech && lastSpeechSeenAt > 0) {
    previousChunkLastSpeechAt = lastSpeechSeenAt;
  }

  resetChunkState();

  if (!hadSpeech || capturedBuffers.length === 0) return;

  const rawPcm16 = resampleTo16k(capturedBuffers, sampleRate);
  const pcm16 = trimSilencePcm(rawPcm16);
  if (pcm16.length < TARGET_SAMPLE_RATE * 0.25) return;

  const wavBytes = encodeWav(pcm16, TARGET_SAMPLE_RATE);
  const audioBase64 = uint8ToBase64(wavBytes);

  chrome.runtime
    .sendMessage({
      type: 'OFFSCREEN_AUDIO_CHUNK',
      tabId: currentTabId,
      audioBase64,
      mimeType: 'audio/wav',
      durationMs,
      rms,
      silenceGapMs,
    } satisfies ExtensionMessage)
    .catch(() => {});
}

function handleCapturedAudioBlock(
  stereoFrame: Int16Array,
  mono: Float32Array,
  frameCount: number,
  rms: number,
  discontinuous = false
) {
  if (!isCapturing || !currentSettings || !audioContext) return;

  if (discontinuous) {
    mediaClock.onPauseTailFinished();
  }

  // High-speed silent episode pre-scan mode
  if (captureMode === 'prescan') {
    if (!prescanPlaying) return;

    if (prescanChunkStartSec === null) {
      prescanChunkStartSec = prescanLastVideoTimeSec;
    }

    prescanBuffers.push(mono);
    prescanSampleCount += mono.length;
    if (rms > prescanPeakRms) prescanPeakRms = rms;

    const effectiveRate = audioContext.sampleRate / Math.max(1, prescanPlaybackRate);
    const accumulatedEpisodeSec = prescanSampleCount / effectiveRate;

    if (accumulatedEpisodeSec >= PRESCAN_CHUNK_EPISODE_SEC) {
      flushPrescanChunk();
    }
    return;
  }

  // Normal mode: feed the 60-second timestamped PCM ring buffer for exact sentence audio mining.
  // Never overwrite the buffer with dead silence while the video is paused (e.g. while reading a dictionary popup).
  const nowMs = Date.now();
  const isDigitalSilence = rms < 0.00035;
  if (isDigitalSilence) {
    consecutiveSilentFrames++;
  } else {
    consecutiveSilentFrames = 0;
  }

  const pipelineLatencySec = getPipelineLatencySec();
  const latencyMediaSec = pipelineLatencySec * videoSyncPlaybackRate;
  const pausedElapsedSec =
    videoSyncReceived && !videoSyncPlaying
      ? Math.max(0, (nowMs - videoSyncWallMs) / 1000) * videoSyncPlaybackRate
      : 0;
  const silentThresholdFrames = frameCount <= 1024 ? 6 : 3;
  const pausedTailFinished =
    videoSyncReceived &&
    !videoSyncPlaying &&
    (nowMs - videoPausedAtWallMs > 240 ||
      pausedElapsedSec > latencyMediaSec + 0.06 ||
      consecutiveSilentFrames >= silentThresholdFrames);
  const stalledSilence =
    videoSyncReceived &&
    videoSyncPlaying &&
    nowMs - videoSyncWallMs > 2200 &&
    consecutiveSilentFrames >= silentThresholdFrames * 2;
  const untimestampedLongSilence = !videoSyncReceived && consecutiveSilentFrames > silentThresholdFrames * 5;

  if (pausedTailFinished || stalledSilence || untimestampedLongSilence) {
    mediaClock.onPauseTailFinished();
  } else {
    const tick = mediaClock.advance(
      frameCount,
      audioContext.sampleRate,
      nowMs,
      pipelineLatencySec,
      videoSyncReceived
        ? {
            received: true,
            timeSec: videoSyncTimeSec,
            wallMs: videoSyncWallMs,
            playing: videoSyncPlaying,
            playbackRate: videoSyncPlaybackRate,
          }
        : null
    );
    if (tick.startNewSegment) {
      audioRing.startNewSegment();
    }
    audioRing.push(stereoFrame, tick.startSec, tick.endSec, { contiguous: tick.contiguous });

    if (
      videoSyncReceived &&
      videoSyncPlaying &&
      !clipCaptureActive &&
      Math.abs(videoSyncPlaybackRate - 1) <= 0.1 &&
      tick.startSec !== null &&
      tick.endSec !== null
    ) {
      rmsRing.push((tick.startSec + tick.endSec) * 0.5, rms);
      dialogueRecorder.pushStereoBlock(
        mono,
        mono,
        audioContext.sampleRate,
        tick.startSec,
        tick.endSec
      );
    }
  }

  if (captureMode !== 'live_stt') return;

  pcmBuffers.push(mono);

  const now = Date.now();
  const elapsed = now - chunkStartedAt;
  const threshold = Math.min(0.02, Math.max(0.001, currentSettings.vadThreshold));

  if (rms >= threshold) {
    if (!speechDetectedInChunk) {
      chunkFirstSpeechAt = now;
    }
    speechDetectedInChunk = true;
    lastSpeechSeenAt = now;
    if (rms > peakRmsInChunk) peakRmsInChunk = rms;
    silenceSince = null;
  } else if (silenceSince === null) {
    silenceSince = now;
  }

  const silenceDuration = silenceSince ? now - silenceSince : 0;

  const shouldSplitOnPause =
    speechDetectedInChunk &&
    elapsed >= 650 &&
    silenceDuration >= currentSettings.silenceSplitMs;

  const shouldSplitOnMaxDuration = elapsed >= currentSettings.chunkDurationMs;

  if (shouldSplitOnPause || shouldSplitOnMaxDuration) {
    flushChunkForLiveStt();
  }
}

async function attachCaptureNode(
  ctx: AudioContext,
  src: MediaStreamAudioSourceNode,
  mute: GainNode,
  sessionId: number
): Promise<boolean> {
  if (!ctx.audioWorklet || typeof AudioWorkletNode === 'undefined') {
    throw new Error('AudioWorklet is not supported in this browser context.');
  }

  const workletUrl = chrome.runtime.getURL('capture-worklet.js');
  await ctx.audioWorklet.addModule(workletUrl);
  if (sessionId !== captureSessionId) return false;

  const node = new AudioWorkletNode(ctx, 'kotostream-capture-processor', {
    numberOfInputs: 1,
    numberOfOutputs: 1,
    outputChannelCount: [1],
    channelCount: 2,
    channelCountMode: 'explicit',
    channelInterpretation: 'speakers',
  });

  node.port.onmessage = (event: MessageEvent) => {
    if (sessionId !== captureSessionId || !isCapturing) return;
    const data = event.data as
      | {
          type?: string;
          stereoBuf?: ArrayBuffer;
          monoBuf?: ArrayBuffer;
          frameCount?: number;
          rms?: number;
          discontinuous?: boolean;
        }
      | undefined;
    if (!data || data.type !== 'chunk' || !data.stereoBuf || !data.monoBuf) return;
    handleCapturedAudioBlock(
      new Int16Array(data.stereoBuf),
      new Float32Array(data.monoBuf),
      data.frameCount ?? 1024,
      data.rms ?? 0,
      Boolean(data.discontinuous)
    );
  };

  src.connect(node);
  node.connect(mute);
  workletNode = node;
  return true;
}

async function resumeContextSafely(ctx: AudioContext, timeoutMs = 1500): Promise<void> {
  if (ctx.state !== 'suspended') return;
  await Promise.race([
    ctx.resume().catch(() => {}),
    new Promise<void>((resolve) => setTimeout(resolve, timeoutMs)),
  ]);
}

async function startCapture(
  streamId: string,
  tabId: number,
  settings: SttSettings,
  mode: 'live_stt' | 'buffer_only' | 'prescan',
  playbackRate = 4
) {
  stopCapture();
  const mySessionId = ++captureSessionId;

  currentTabId = tabId;
  currentSettings = settings;
  captureMode = mode;
  resetChunkState();
  resetPrescanState(playbackRate);
  resetVideoSyncState();
  rmsRing.clear();
  dialogueRecorder.clear();

  // Explicitly disable WebRTC mic DSP (AEC/AGC/NS/HPF) via `optional` so Chromium never
  // alters clean digital tab audio and never rejects the single-use tabCapture streamId.
  const constraints = {
    audio: {
      mandatory: {
        chromeMediaSource: 'tab',
        chromeMediaSourceId: streamId,
      },
      optional: [
        { echoCancellation: false },
        { autoGainControl: false },
        { noiseSuppression: false },
        { googEchoCancellation: false },
        { googAutoGainControl: false },
        { googNoiseSuppression: false },
        { googHighpassFilter: false },
      ],
    },
    video: false,
  } as unknown as MediaStreamConstraints;

  try {
    const stream = await navigator.mediaDevices.getUserMedia(constraints);
    if (mySessionId !== captureSessionId) {
      for (const track of stream.getTracks()) track.stop();
      return;
    }
    mediaStream = stream;

    // Only call applyConstraints if Chrome actually left any mic DSP enabled (avoids startup glitches)
    for (const track of mediaStream.getAudioTracks()) {
      const trackSettings = typeof track.getSettings === 'function' ? track.getSettings() : {};
      if (
        trackSettings.echoCancellation === true ||
        trackSettings.autoGainControl === true ||
        trackSettings.noiseSuppression === true
      ) {
        await track
          .applyConstraints({
            echoCancellation: false,
            autoGainControl: false,
            noiseSuppression: false,
          })
          .catch(() => {});
        if (mySessionId !== captureSessionId) return;
      }

      track.addEventListener('ended', () => {
        if (!isCapturing || currentTabId !== tabId || mySessionId !== captureSessionId) return;
        stopCapture();
        chrome.runtime
          .sendMessage({ type: 'OFFSCREEN_CAPTURE_ENDED', tabId } satisfies ExtensionMessage)
          .catch(() => {});
      });
    }

    // Use 'playback' latencyHint for generous hardware buffering (eliminates PipeWire/ALSA/CoreAudio/WASAPI
    // underrun crackles & pops that occur with default 'interactive' low-latency buffers).
    let ctx: AudioContext;
    try {
      ctx = new AudioContext({ latencyHint: 'playback' });
    } catch {
      ctx = new AudioContext();
    }
    audioContext = ctx;

    // Auto-recover if OS audio device changes (e.g. Bluetooth / HDMI switch) suspend the context
    ctx.addEventListener('statechange', () => {
      if (mySessionId === captureSessionId && isCapturing && ctx.state === 'suspended') {
        void ctx.resume().catch(() => {});
      }
    });

    await resumeContextSafely(ctx);
    if (mySessionId !== captureSessionId) {
      void ctx.close().catch(() => {});
      return;
    }

    const src = ctx.createMediaStreamSource(mediaStream);
    sourceNode = src;

    // Speaker passthrough gain:
    // Starts at 0 and smoothly ramps to 1 (or stays 0 in prescan/clipCapture) to guarantee zero startup pop.
    const passGain = ctx.createGain();
    passGain.channelCount = 2;
    passGain.channelCountMode = 'explicit';
    passGain.channelInterpretation = 'speakers';
    passGain.gain.setValueAtTime(0, ctx.currentTime);
    passthroughGain = passGain;
    src.connect(passGain);
    passGain.connect(ctx.destination);

    const mGain = ctx.createGain();
    mGain.gain.setValueAtTime(0, ctx.currentTime);
    muteGain = mGain;
    mGain.connect(ctx.destination);

    audioRing = new TimestampedAudioRing(RING_BUFFER_SECONDS, ctx.sampleRate, 2);
    isCapturing = true;

    const attached = await attachCaptureNode(ctx, src, mGain, mySessionId);
    if (!attached || mySessionId !== captureSessionId) return;

    // Check LIVE captureMode & clipCaptureActive (they may have changed during async startup)
    if (captureMode !== 'prescan' && !clipCaptureActive) {
      setPassthroughVolume(1);
    }
  } catch (err) {
    if (mySessionId === captureSessionId) {
      stopCapture();
    }
    throw err;
  }
}

function setCaptureMode(mode: 'buffer_only' | 'prescan', playbackRate?: number) {
  if (!isCapturing) return;
  if (captureMode === 'prescan' && mode !== 'prescan') {
    flushPrescanChunk();
  }
  captureMode = mode;
  setPassthroughVolume(mode === 'prescan' || clipCaptureActive ? 0 : 1);
  if (mode === 'prescan') {
    resetPrescanState(playbackRate ?? 4);
  } else {
    // Clear ring buffer so high-speed audio never leaks into sentence audio mining
    audioRing.clear();
    rmsRing.clear();
    dialogueRecorder.clear();
    resetVideoSyncState();
  }
}

/**
 * Smoothly ramps speaker passthrough to 0 before tearing down hardware audio nodes so
 * explicitly stopping capture during playback never produces an audible disconnect pop.
 */
async function stopCaptureSmooth(): Promise<void> {
  const sessionAtStop = captureSessionId;
  if (passthroughGain && audioContext && audioContext.state === 'running') {
    isCapturing = false;
    setPassthroughVolume(0);
    await new Promise<void>((r) => setTimeout(r, 25));
    if (captureSessionId !== sessionAtStop) return;
  }
  stopCapture();
}

function stopCapture() {
  captureSessionId++;
  isCapturing = false;

  if (workletNode) {
    try {
      workletNode.port.postMessage({ type: 'stop' });
      workletNode.port.onmessage = null;
      workletNode.disconnect();
    } catch {
      // ignore
    }
    workletNode = null;
  }

  if (sourceNode) {
    try {
      sourceNode.disconnect();
    } catch {
      // ignore
    }
    sourceNode = null;
  }

  if (passthroughGain) {
    try {
      setPassthroughVolume(0, true);
      passthroughGain.disconnect();
    } catch {
      // ignore
    }
    passthroughGain = null;
  }

  if (muteGain) {
    try {
      muteGain.disconnect();
    } catch {
      // ignore
    }
    muteGain = null;
  }

  if (mediaStream) {
    for (const track of mediaStream.getTracks()) {
      track.stop();
    }
    mediaStream = null;
  }

  if (audioContext) {
    void audioContext.close().catch(() => {});
    audioContext = null;
  }

  resetChunkState();
  resetPrescanState();
  resetVideoSyncState();
  audioRing.clear();
  rmsRing.clear();
  dialogueRecorder.clear();
  lastSpeechSeenAt = 0;
  previousChunkLastSpeechAt = 0;
  currentTabId = null;
}

chrome.runtime.onMessage.addListener((message: ExtensionMessage, _sender, sendResponse) => {
  if (message.type === 'OFFSCREEN_START_AUDIO') {
    startCapture(message.streamId, message.tabId, message.settings, message.mode, message.playbackRate)
      .then(() => sendResponse({ ok: true }))
      .catch((err) => sendResponse({ error: err instanceof Error ? err.message : String(err) }));
    return true;
  }

  if (message.type === 'OFFSCREEN_SET_MODE') {
    setCaptureMode(message.mode, message.playbackRate);
    sendResponse({ ok: true });
    return false;
  }

  if (message.type === 'OFFSCREEN_PRESCAN_SYNC') {
    if (captureMode === 'prescan' && audioContext) {
      const nextRate = Math.max(1, message.playbackRate);
      const rateChanged = Math.abs(nextRate - prescanPlaybackRate) > 0.05;
      const effectiveRate = audioContext.sampleRate / Math.max(1, prescanPlaybackRate);
      const bufferedEpisodeSec = prescanSampleCount / effectiveRate;

      // Flush cleanly before a playbackRate change or buffering stall (if >= 3s buffered)
      if ((rateChanged && bufferedEpisodeSec >= 1) || (!message.playing && bufferedEpisodeSec >= 3)) {
        flushPrescanChunk(message.currentTimeSec);
      }

      prescanPlaybackRate = nextRate;
      prescanLastVideoTimeSec = message.currentTimeSec;
      prescanPlaying = message.playing;

      // If starting a fresh chunk after a pause/stall, lock its start time to the exact video.currentTime
      if (prescanSampleCount === 0) {
        prescanChunkStartSec = message.currentTimeSec;
      }

      if (message.flushNow) {
        flushPrescanChunk(message.currentTimeSec);
        prescanPlaying = false;
      }
    }
    sendResponse({ ok: true });
    return false;
  }

  if (message.type === 'OFFSCREEN_STOP_AUDIO') {
    void stopCaptureSmooth().then(() => sendResponse({ ok: true }));
    return true;
  }

  if (message.type === 'OFFSCREEN_GET_STATE') {
    sendResponse({
      isCapturing,
      tabId: currentTabId,
      mode: captureMode,
    });
    return false;
  }

  if (message.type === 'OFFSCREEN_UPDATE_SETTINGS') {
    currentSettings = message.settings;
    sendResponse({ ok: true });
    return false;
  }

  if (message.type === 'OFFSCREEN_VIDEO_SYNC') {
    if (currentTabId === null || message.tabId === currentTabId) {
      if (audioContext && audioContext.state === 'suspended') {
        void audioContext.resume().catch(() => {});
      }
      const wasReceived = videoSyncReceived;
      const prevTimeSec = videoSyncTimeSec;
      const wasPlaying = videoSyncPlaying;
      const prevRate = videoSyncPlaybackRate;
      const nextRate = Math.max(0.25, message.playbackRate || 1);

      videoSyncReceived = true;
      videoSyncTimeSec = Math.max(0, message.currentTimeSec);
      videoSyncWallMs = message.sentAtMs || Date.now();
      videoSyncPlaying = message.playing;
      videoSyncPlaybackRate = nextRate;

      if (message.seeked) {
        audioRing.startNewSegment();
        mediaClock.onSeek();
        if (
          !wasReceived ||
          Math.abs(videoSyncTimeSec - prevTimeSec) > 3 ||
          videoSyncTimeSec < prevTimeSec - 1
        ) {
          rmsRing.clear();
        }
      } else if (Math.abs(nextRate - prevRate) > 0.05) {
        mediaClock.onRateChange();
      }

      if (wasPlaying && !message.playing) {
        videoPausedAtWallMs = Date.now();
      }
    }
    sendResponse({ ok: true });
    return false;
  }

  if (message.type === 'OFFSCREEN_SET_CLIP_CAPTURE_MODE') {
    if (currentTabId === null || message.tabId === currentTabId) {
      if (audioContext && audioContext.state === 'suspended') {
        void audioContext.resume().catch(() => {});
      }
      clipCaptureActive = message.active;
      if (message.startNewSegment) {
        audioRing.startNewSegment();
        mediaClock.onSeek();
      }
      setPassthroughVolume(captureMode === 'prescan' || clipCaptureActive ? 0 : 1);
    }
    sendResponse({ ok: true });
    return false;
  }

  if (message.type === 'OFFSCREEN_GET_RECENT_AUDIO') {
    sendResponse(
      sliceRecentAudioWav(message.durationMs, message.startTimeSec, message.endTimeSec)
    );
    return false;
  }

  if (message.type === 'OFFSCREEN_GET_RMS_HISTORY') {
    sendResponse({
      ok: true,
      samples: rmsRing.getRecent(message.windowSec ?? 45),
    });
    return false;
  }

  if (message.type === 'OFFSCREEN_EXPORT_CONDENSED_AUDIO') {
    buildCondensedAudioFromCues(dialogueRecorder, message.cues)
      .then((audio) => {
        if (!audio) {
          sendResponse({
            ok: false,
            error: 'No dialogue audio captured for the requested cues yet.',
          });
          return;
        }
        sendResponse({ ok: true, audio });
      })
      .catch((err) => {
        sendResponse({
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      });
    return true;
  }

  return false;
});
