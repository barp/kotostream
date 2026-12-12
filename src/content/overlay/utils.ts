import type { ExtensionMessage } from '../../types';
import { escapeHtml } from '../../core/html';

export { escapeHtml };

export function safeSendMessage<T = unknown>(message: ExtensionMessage): Promise<T | undefined> {
  if (typeof chrome === 'undefined' || !chrome.runtime?.id) {
    return Promise.resolve(undefined);
  }
  try {
    return chrome.runtime.sendMessage(message).catch(() => undefined) as Promise<T | undefined>;
  } catch {
    return Promise.resolve(undefined);
  }
}

export function formatSeconds(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${m}:${String(rem).padStart(2, '0')}`;
}

function base64ToArrayBuffer(base64: string): ArrayBuffer {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
}

let sharedPreviewAudioCtx: AudioContext | null = null;
let activeAudioStopper: (() => void) | null = null;
let activeAudioSeq = 0;

function getPreviewAudioContext(): AudioContext {
  if (sharedPreviewAudioCtx && sharedPreviewAudioCtx.state !== 'closed') {
    return sharedPreviewAudioCtx;
  }
  try {
    sharedPreviewAudioCtx = new AudioContext({ latencyHint: 'playback' });
  } catch {
    sharedPreviewAudioCtx = new AudioContext();
  }
  return sharedPreviewAudioCtx;
}

export function stopActiveBase64Audio(): void {
  activeAudioSeq++;
  if (activeAudioStopper) {
    const stopper = activeAudioStopper;
    activeAudioStopper = null;
    stopper();
  }
}

/**
 * Plays a base64 audio clip using a shared Web Audio API context (immune to Amazon Prime / Netflix
 * media-src CSP!) with smooth fade-in and fade-out gain ramps so starting, stopping, or rapidly
 * re-clicking preview clips never pops or leaks hardware audio streams.
 */
export async function playBase64Audio(
  base64: string,
  mimeType = 'audio/wav',
  onEnded?: () => void
): Promise<void> {
  stopActiveBase64Audio();
  const seq = ++activeAudioSeq;

  try {
    const ctx = getPreviewAudioContext();
    if (ctx.state === 'suspended') {
      await ctx.resume();
    }
    const arrayBuffer = base64ToArrayBuffer(base64);
    const audioBuffer = await ctx.decodeAudioData(arrayBuffer);
    if (seq !== activeAudioSeq) {
      onEnded?.();
      return;
    }

    const source = ctx.createBufferSource();
    source.buffer = audioBuffer;
    const gainNode = ctx.createGain();
    const now = ctx.currentTime;
    gainNode.gain.setValueAtTime(0, now);
    gainNode.gain.linearRampToValueAtTime(1, now + 0.004);

    source.connect(gainNode);
    gainNode.connect(ctx.destination);

    let finished = false;
    let cleaned = false;
    const cleanupNodes = () => {
      if (cleaned) return;
      cleaned = true;
      try {
        source.disconnect();
      } catch {
        // ignore
      }
      try {
        gainNode.disconnect();
      } catch {
        // ignore
      }
    };

    const finish = () => {
      if (finished) return;
      finished = true;
      if (activeAudioStopper === stop) activeAudioStopper = null;
      cleanupNodes();
      onEnded?.();
    };

    const stop = () => {
      if (finished) return;
      finished = true;
      if (activeAudioStopper === stop) activeAudioStopper = null;
      // Keep onended bound to cleanupNodes so nodes disconnect AFTER the 12ms fade actually finishes
      source.onended = cleanupNodes;
      try {
        const t = ctx.currentTime;
        if (typeof gainNode.gain.cancelAndHoldAtTime === 'function') {
          gainNode.gain.cancelAndHoldAtTime(t);
        } else {
          const cur = gainNode.gain.value;
          gainNode.gain.cancelScheduledValues(t);
          gainNode.gain.setValueAtTime(cur, t);
        }
        gainNode.gain.linearRampToValueAtTime(0, t + 0.012);
        source.stop(t + 0.015);
        window.setTimeout(cleanupNodes, 250);
      } catch {
        cleanupNodes();
      }
      onEnded?.();
    };

    activeAudioStopper = stop;
    source.onended = finish;
    source.start(now);
  } catch {
    if (seq !== activeAudioSeq) {
      onEnded?.();
      return;
    }
    // Fallback to Blob URL Audio element
    try {
      const blob = new Blob([base64ToArrayBuffer(base64)], { type: mimeType });
      const url = URL.createObjectURL(blob);
      const audio = new Audio(url);
      let stopped = false;
      const finish = () => {
        if (stopped) return;
        stopped = true;
        if (activeAudioStopper === stop) activeAudioStopper = null;
        URL.revokeObjectURL(url);
        onEnded?.();
      };
      const stop = () => {
        audio.pause();
        finish();
      };
      activeAudioStopper = stop;
      audio.onended = finish;
      audio.onerror = finish;
      await audio.play().catch(finish);
    } catch {
      onEnded?.();
    }
  }
}
