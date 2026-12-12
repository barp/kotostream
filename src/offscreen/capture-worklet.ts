/**
 * Real-time AudioWorkletProcessor for KotoStream tab audio capture.
 *
 * Runs on Chromium's high-priority audio rendering thread (completely off the main JS thread),
 * eliminating the frame dropouts, GC pauses, and popping/crackling caused by legacy ScriptProcessorNode.
 *
 * Batches 1024 stereo frames (~21.3 ms @ 48 kHz) into tightly packed Int16 stereo + Float32 mono
 * buffers and transfers their underlying ArrayBuffers with zero-copy semantics via postMessage.
 */

declare class AudioWorkletProcessor {
  readonly port: MessagePort;
  constructor(options?: unknown);
  process(
    inputs: Float32Array[][],
    outputs: Float32Array[][],
    parameters: Record<string, Float32Array>
  ): boolean;
}

declare function registerProcessor(
  name: string,
  processorCtor: new (options?: unknown) => AudioWorkletProcessor
): void;

declare const currentFrame: number;

const CHUNK_FRAMES = 1024;

class KotoStreamCaptureProcessor extends AudioWorkletProcessor {
  private stereo = new Int16Array(CHUNK_FRAMES * 2);
  private mono = new Float32Array(CHUNK_FRAMES);
  private writePos = 0;
  private sumSq = 0;
  private totalFramesEmitted = 0;
  private expectedNextFrame: number | null = null;
  private chunkHasDiscontinuity = false;
  private active = true;

  constructor() {
    super();
    this.port.onmessage = (event: MessageEvent) => {
      if (event.data && event.data.type === 'stop') {
        this.active = false;
      }
    };
  }

  process(inputs: Float32Array[][]): boolean {
    if (!this.active) {
      return false;
    }

    const input = inputs[0];
    if (!input || input.length === 0 || !input[0] || input[0].length === 0) {
      this.expectedNextFrame = null;
      this.chunkHasDiscontinuity = true;
      return true;
    }

    const left = input[0];
    const right = input.length > 1 && input[1] && input[1].length === left.length ? input[1] : left;
    const len = left.length;

    const frameNow = typeof currentFrame === 'number' ? currentFrame : null;
    if (frameNow !== null) {
      if (this.expectedNextFrame !== null && Math.abs(frameNow - this.expectedNextFrame) > len) {
        this.chunkHasDiscontinuity = true;
      }
      this.expectedNextFrame = frameNow + len;
    }

    let idx = 0;
    while (idx < len) {
      const space = CHUNK_FRAMES - this.writePos;
      const toCopy = len - idx < space ? len - idx : space;

      let pos = this.writePos;
      let sumSq = this.sumSq;
      const stereo = this.stereo;
      const mono = this.mono;

      for (let i = 0; i < toCopy; i++) {
        const lRaw = left[idx + i];
        const rRaw = right[idx + i];
        const lSafe = Number.isFinite(lRaw) ? lRaw : 0;
        const rSafe = Number.isFinite(rRaw) ? rRaw : 0;
        const l = lSafe < -1 ? -1 : lSafe > 1 ? 1 : lSafe;
        const r = rSafe < -1 ? -1 : rSafe > 1 ? 1 : rSafe;

        const outBase = pos * 2;
        stereo[outBase] = l < 0 ? Math.round(l * 0x8000) : Math.round(l * 0x7fff);
        stereo[outBase + 1] = r < 0 ? Math.round(r * 0x8000) : Math.round(r * 0x7fff);

        const m = (l + r) * 0.5;
        mono[pos] = m;
        sumSq += m * m;
        pos++;
      }

      this.writePos = pos;
      this.sumSq = sumSq;
      idx += toCopy;

      if (this.writePos >= CHUNK_FRAMES) {
        const rms = Math.sqrt(this.sumSq / CHUNK_FRAMES);
        const outStereo = this.stereo;
        const outMono = this.mono;
        const samplePosition = this.totalFramesEmitted;
        const discontinuous = this.chunkHasDiscontinuity;

        this.totalFramesEmitted += CHUNK_FRAMES;
        this.stereo = new Int16Array(CHUNK_FRAMES * 2);
        this.mono = new Float32Array(CHUNK_FRAMES);
        this.writePos = 0;
        this.sumSq = 0;
        this.chunkHasDiscontinuity = false;

        this.port.postMessage(
          {
            type: 'chunk',
            stereoBuf: outStereo.buffer,
            monoBuf: outMono.buffer,
            frameCount: CHUNK_FRAMES,
            rms,
            samplePosition,
            discontinuous,
          },
          [outStereo.buffer, outMono.buffer]
        );
      }
    }

    return true;
  }
}

registerProcessor('kotostream-capture-processor', KotoStreamCaptureProcessor);
