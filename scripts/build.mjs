import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import react from '@vitejs/plugin-react';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const distDir = path.join(rootDir, 'dist');

/**
 * Pure-Node minimal PNG encoder to generate crisp extension icons (16, 48, 128px)
 * with an indigo-to-violet gradient badge and a clean inner geometric waveform/accent.
 */
function createPngBuffer(size) {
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
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const raw = Buffer.alloc((size * 4 + 1) * size);
  const radius = size * 0.22;

  for (let y = 0; y < size; y++) {
    const rowStart = y * (size * 4 + 1);
    raw[rowStart] = 0; // filter type 0
    for (let x = 0; x < size; x++) {
      const px = rowStart + 1 + x * 4;

      // Rounded rectangle alpha mask
      const dx = Math.max(radius - x, 0, x - (size - 1 - radius));
      const dy = Math.max(radius - y, 0, y - (size - 1 - radius));
      const dist = Math.sqrt(dx * dx + dy * dy);
      const alpha = dist <= radius ? 255 : dist < radius + 1 ? Math.round((1 - (dist - radius)) * 255) : 0;

      // Gradient matching --ks-accent-grad (#5b5ef7 -> #7c5cff) with subtle top specular sheen
      const t = (x + y) / (2 * size);
      const sheen = Math.max(0, 1 - (y / size) * 4.5) * 14;
      let r = Math.min(255, Math.round(91 + (124 - 91) * t + sheen));
      let g = Math.min(255, Math.round(94 + (92 - 94) * t + sheen));
      let b = Math.min(255, Math.round(247 + (255 - 247) * t + sheen * 0.4));

      // Draw crisp white stylized "言" (koto / word) kanji mark in the center
      const nx = x / size;
      const ny = y / size;
      const inTopDot = ny >= 0.16 && ny <= 0.23 && nx >= 0.42 && nx <= 0.58;
      const inTopBar = ny >= 0.29 && ny <= 0.36 && nx >= 0.20 && nx <= 0.80;
      const inMidBar1 = ny >= 0.43 && ny <= 0.49 && nx >= 0.30 && nx <= 0.70;
      const inMidBar2 = ny >= 0.55 && ny <= 0.61 && nx >= 0.30 && nx <= 0.70;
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

async function runBuild() {
  fs.rmSync(distDir, { recursive: true, force: true });

  // 1. Build HTML pages (popup, dashboard, offscreen) + background service worker
  await build({
    root: rootDir,
    plugins: [react()],
    base: './',
    build: {
      outDir: distDir,
      emptyOutDir: true,
      sourcemap: false,
      rollupOptions: {
        input: {
          popup: path.join(rootDir, 'src/popup/index.html'),
          dashboard: path.join(rootDir, 'src/dashboard/index.html'),
          offscreen: path.join(rootDir, 'src/offscreen/offscreen.html'),
          background: path.join(rootDir, 'src/background/index.ts'),
        },
        output: {
          entryFileNames: (chunkInfo) => {
            if (chunkInfo.name === 'background') return 'background.js';
            return 'assets/[name]-[hash].js';
          },
          chunkFileNames: 'assets/[name]-[hash].js',
          assetFileNames: 'assets/[name]-[hash][extname]',
        },
      },
    },
  });

  // 2. Build content script as a single self-contained IIFE bundle
  await build({
    root: rootDir,
    configFile: false,
    build: {
      outDir: distDir,
      emptyOutDir: false,
      sourcemap: false,
      lib: {
        entry: path.join(rootDir, 'src/content/index.ts'),
        name: 'KotoStreamContent',
        formats: ['iife'],
        fileName: () => 'content.js',
      },
      rollupOptions: {
        output: {
          extend: true,
        },
      },
    },
  });

  // 2b. Build MAIN-world Netflix subtitle bridge as a self-contained IIFE bundle
  await build({
    root: rootDir,
    configFile: false,
    build: {
      outDir: distDir,
      emptyOutDir: false,
      sourcemap: false,
      lib: {
        entry: path.join(rootDir, 'src/content/netflix-bridge.ts'),
        name: 'KotoStreamNetflixBridge',
        formats: ['iife'],
        fileName: () => 'netflix-bridge.js',
      },
      rollupOptions: {
        output: {
          extend: true,
        },
      },
    },
  });

  // 2c. Build real-time AudioWorklet processor as an ES module for audioWorklet.addModule()
  await build({
    root: rootDir,
    configFile: false,
    build: {
      outDir: distDir,
      emptyOutDir: false,
      sourcemap: false,
      lib: {
        entry: path.join(rootDir, 'src/offscreen/capture-worklet.ts'),
        formats: ['es'],
        fileName: () => 'capture-worklet.js',
      },
    },
  });

  // 3. Generate PNG icons
  const iconsDir = path.join(distDir, 'icons');
  fs.mkdirSync(iconsDir, { recursive: true });
  for (const size of [16, 48, 128]) {
    fs.writeFileSync(path.join(iconsDir, `icon${size}.png`), createPngBuffer(size));
  }

  // 3b. Copy Kuromoji MeCab IPADIC dictionary files into dist/dict/
  const srcDictDir = path.join(rootDir, 'node_modules/@sglkc/kuromoji/dict');
  const distDictDir = path.join(distDir, 'dict');
  fs.mkdirSync(distDictDir, { recursive: true });
  for (const file of fs.readdirSync(srcDictDir)) {
    fs.copyFileSync(path.join(srcDictDir, file), path.join(distDictDir, file));
  }

  // 4. Write manifest.json from single source of truth (src/manifest.json)
  const manifestSrcPath = path.join(rootDir, 'src/manifest.json');
  const manifestJson = JSON.parse(fs.readFileSync(manifestSrcPath, 'utf-8'));

  if (process.env.STRIP_MANIFEST_KEY === '1') {
    delete manifestJson.key;
  }

  const manifestPath = path.join(distDir, 'manifest.json');
  fs.writeFileSync(manifestPath, JSON.stringify(manifestJson, null, 2));

  // Guard against permission drift between this script and src/manifest.ts: the extension
  // silently breaks (chrome.storage.local capped at 10 MB) if a required permission goes
  // missing from the shipped manifest.
  const REQUIRED_PERMISSIONS = ['storage', 'unlimitedStorage', 'notifications', 'tabCapture', 'offscreen', 'tabs', 'scripting'];
  const written = JSON.parse(fs.readFileSync(manifestPath, 'utf-8'));
  const missing = REQUIRED_PERMISSIONS.filter((p) => !written.permissions?.includes(p));
  if (missing.length > 0) {
    throw new Error(`Built manifest.json is missing required permissions: ${missing.join(', ')}`);
  }

  let extensionIdSuffix = '';
  if (process.env.STRIP_MANIFEST_KEY !== '1') {
    if (typeof written.key !== 'string' || !written.key.trim()) {
      throw new Error('Built manifest.json is missing the public "key" needed for a deterministic extension ID.');
    }
    const der = Buffer.from(written.key, 'base64');
    crypto.createPublicKey({ key: der, format: 'der', type: 'spki' });
    const hash = crypto.createHash('sha256').update(der).digest();
    const extensionId = Array.from(hash.subarray(0, 16))
      .map((b) => String.fromCharCode(97 + (b >> 4)) + String.fromCharCode(97 + (b & 0x0f)))
      .join('');
    extensionIdSuffix = ` (ID: ${extensionId})`;
  }

  console.log(`✓ KotoStream extension built successfully into dist/${extensionIdSuffix}`);
}

runBuild().catch((err) => {
  console.error(err);
  process.exit(1);
});
