import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import react from '@vitejs/plugin-react';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const vnRootDir = path.join(rootDir, 'src/vn');
const distVnDir = path.join(rootDir, 'dist-vn');
const tauriIconsDir = path.join(rootDir, 'src-tauri/icons');

/**
 * Generates KotoStream's indigo-to-violet "言" PNG icon for both the VN web bundle
 * and Tauri's desktop bundle icons (`src-tauri/icons/`).
 */
export function createKotoStreamPng(size) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

  function crc32(buf) {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) {
      c ^= buf[i];
      for (let k = 0; k < 8; k++) {
        c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
      }
    }
    return (c ^ 0xffffffff) >>> 0;
  }

  function makeChunk(type, data) {
    const typeBuf = Buffer.from(type, 'ascii');
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(data.length, 0);
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
    return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const raw = Buffer.alloc((size * 4 + 1) * size);
  const radius = size * 0.22;

  for (let y = 0; y < size; y++) {
    const rowStart = y * (size * 4 + 1);
    raw[rowStart] = 0;
    for (let x = 0; x < size; x++) {
      const px = rowStart + 1 + x * 4;
      const dx = Math.max(radius - x, 0, x - (size - 1 - radius));
      const dy = Math.max(radius - y, 0, y - (size - 1 - radius));
      const dist = Math.sqrt(dx * dx + dy * dy);
      const alpha =
        dist <= radius ? 255 : dist < radius + 1 ? Math.round((1 - (dist - radius)) * 255) : 0;

      const t = (x + y) / (2 * size);
      const sheen = Math.max(0, 1 - (y / size) * 4.5) * 14;
      let r = Math.min(255, Math.round(91 + (124 - 91) * t + sheen));
      let g = Math.min(255, Math.round(94 + (92 - 94) * t + sheen));
      let b = Math.min(255, Math.round(247 + (255 - 247) * t + sheen * 0.4));

      const nx = x / size;
      const ny = y / size;
      const inTopDot = ny >= 0.16 && ny <= 0.23 && nx >= 0.42 && nx <= 0.58;
      const inTopBar = ny >= 0.29 && ny <= 0.36 && nx >= 0.2 && nx <= 0.8;
      const inMidBar1 = ny >= 0.43 && ny <= 0.49 && nx >= 0.3 && nx <= 0.7;
      const inMidBar2 = ny >= 0.55 && ny <= 0.61 && nx >= 0.3 && nx <= 0.7;
      const inBoxOuter = ny >= 0.68 && ny <= 0.84 && nx >= 0.29 && nx <= 0.71;
      const inBoxInner = ny >= 0.73 && ny <= 0.79 && nx >= 0.36 && nx <= 0.64;

      if (inTopDot || inTopBar || inMidBar1 || inMidBar2 || (inBoxOuter && !inBoxInner)) {
        r = 255;
        g = 255;
        b = 255;
      }

      raw[px] = r;
      raw[px + 1] = g;
      raw[px + 2] = b;
      raw[px + 3] = alpha;
    }
  }

  const compressed = zlib.deflateSync(raw);
  return Buffer.concat([
    signature,
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', compressed),
    makeChunk('IEND', Buffer.alloc(0)),
  ]);
}

export function ensureTauriIcons() {
  fs.mkdirSync(tauriIconsDir, { recursive: true });
  fs.writeFileSync(path.join(tauriIconsDir, '32x32.png'), createKotoStreamPng(32));
  fs.writeFileSync(path.join(tauriIconsDir, '128x128.png'), createKotoStreamPng(128));
  fs.writeFileSync(path.join(tauriIconsDir, 'icon.png'), createKotoStreamPng(256));
}

export function copyKuromojiDict(targetDir) {
  const srcDictDir = path.join(rootDir, 'node_modules/@sglkc/kuromoji/dict');
  const dstDictDir = path.join(targetDir, 'dict');
  fs.mkdirSync(dstDictDir, { recursive: true });
  for (const file of fs.readdirSync(srcDictDir)) {
    fs.copyFileSync(path.join(srcDictDir, file), path.join(dstDictDir, file));
  }
}

async function runBuild() {
  fs.rmSync(distVnDir, { recursive: true, force: true });
  ensureTauriIcons();

  await build({
    root: vnRootDir,
    envDir: rootDir,
    plugins: [react()],
    base: './',
    build: {
      outDir: distVnDir,
      emptyOutDir: true,
      sourcemap: false,
      rollupOptions: {
        input: path.join(vnRootDir, 'index.html'),
      },
    },
  });

  copyKuromojiDict(distVnDir);
  console.log('✓ KotoStream VN frontend built successfully into dist-vn/');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runBuild().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
