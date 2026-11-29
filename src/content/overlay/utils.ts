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

let activeAudioStopper: (() => void) | null = null;
let activeAudioSeq = 0;

export function stopActiveBase64Audio(): void {
  activeAudioSeq++;
  if (activeAudioStopper) {
    const stopper = activeAudioStopper;
    activeAudioStopper = null;
    stopper();
  }
}

/**
 * Plays a base64 audio clip using Web Audio API (immune to Amazon Prime / Netflix media-src CSP!).
 * Stops any previously playing preview clip so rapid clicks never stack audio.
 */
export async function playBase64Audio(
  base64: string,
  mimeType = 'audio/wav',
  onEnded?: () => void
): Promise<void> {
  stopActiveBase64Audio();
  const seq = ++activeAudioSeq;

  try {
    const ctx = new AudioContext();
    const arrayBuffer = base64ToArrayBuffer(base64);
    const audioBuffer = await ctx.decodeAudioData(arrayBuffer);
    if (seq !== activeAudioSeq) {
      void ctx.close().catch(() => {});
      onEnded?.();
      return;
    }
    const source = ctx.createBufferSource();
    source.buffer = audioBuffer;
    source.connect(ctx.destination);

    let stopped = false;
    const finish = () => {
      if (stopped) return;
      stopped = true;
      if (activeAudioStopper === stop) activeAudioStopper = null;
      void ctx.close().catch(() => {});
      onEnded?.();
    };
    const stop = () => {
      if (stopped) return;
      try {
        source.stop();
      } catch {
        // ignore if already stopped
      }
      finish();
    };

    activeAudioStopper = stop;
    source.onended = finish;
    source.start(0);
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
