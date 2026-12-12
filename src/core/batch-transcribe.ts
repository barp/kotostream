import type { ExtensionMessage, SubtitleLine } from '../types';
import { TARGET_SAMPLE_RATE, encodeWav, resampleTo16k, uint8ToBase64 } from './audio-dsp';

const CHUNK_DURATION_SEC = 25;

/**
 * Decodes an uploaded audio/video file in the browser, slices it into 25-second 16kHz mono WAV
 * chunks (resampling per-chunk to avoid large peak RAM allocations and UI freezes), and
 * batch-transcribes them at highest quality via OpenRouter with exact video timestamps.
 */
export async function preTranscribeMediaFile(
  file: File,
  onProgress?: (done: number, total: number) => void
): Promise<SubtitleLine[]> {
  const arrayBuffer = await file.arrayBuffer();
  const audioCtx = new AudioContext();
  let decoded: AudioBuffer;
  try {
    decoded = await audioCtx.decodeAudioData(arrayBuffer);
  } finally {
    await audioCtx.close().catch(() => {});
  }

  const numChannels = decoded.numberOfChannels;
  if (numChannels === 0 || decoded.length === 0) {
    onProgress?.(1, 1);
    return [];
  }

  const channelData: Float32Array[] = [];
  for (let ch = 0; ch < numChannels; ch++) {
    channelData.push(decoded.getChannelData(ch));
  }

  const srcFramesPerChunk = Math.max(1, Math.round(decoded.sampleRate * CHUNK_DURATION_SEC));
  const totalChunks = Math.max(1, Math.ceil(decoded.length / srcFramesPerChunk));
  const allCues: SubtitleLine[] = [];

  for (let i = 0; i < totalChunks; i++) {
    onProgress?.(i, totalChunks);
    const startFrame = i * srcFramesPerChunk;
    const endFrame = Math.min(decoded.length, startFrame + srcFramesPerChunk);
    const chunkLen = endFrame - startFrame;
    if (chunkLen <= 0) continue;

    const monoChunk = new Float32Array(chunkLen);
    const invChannels = 1 / numChannels;
    for (let ch = 0; ch < numChannels; ch++) {
      const data = channelData[ch];
      for (let j = 0; j < chunkLen; j++) {
        monoChunk[j] += data[startFrame + j] * invChannels;
      }
    }

    const slice = resampleTo16k([monoChunk], decoded.sampleRate);
    const chunkOffsetSec = startFrame / decoded.sampleRate;

    // Skip completely silent chunks
    if (isSilentPcm(slice)) continue;

    const wavBytes = encodeWav(slice, TARGET_SAMPLE_RATE);
    const audioBase64 = uint8ToBase64(wavBytes);

    const res = (await chrome.runtime.sendMessage({
      type: 'BATCH_TRANSCRIBE_CHUNK',
      audioBase64,
      mimeType: 'audio/wav',
      chunkOffsetSec,
    } satisfies ExtensionMessage)) as { cues?: SubtitleLine[]; error?: string };

    if (res?.error) {
      throw new Error(res.error);
    }

    if (res?.cues && res.cues.length > 0) {
      allCues.push(...res.cues);
    }
  }

  onProgress?.(totalChunks, totalChunks);
  return allCues.sort((a, b) => (a.videoTimeSec ?? 0) - (b.videoTimeSec ?? 0));
}

function isSilentPcm(samples: Int16Array): boolean {
  let peak = 0;
  for (let i = 0; i < samples.length; i += 16) {
    const v = Math.abs(samples[i]);
    if (v > peak) peak = v;
    if (peak > 220) return false;
  }
  return true;
}
