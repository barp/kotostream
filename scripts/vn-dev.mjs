import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';
import { ensureTauriIcons } from './build-vn.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const vnRootDir = path.join(rootDir, 'src/vn');
const kuromojiDictDir = path.join(rootDir, 'node_modules/@sglkc/kuromoji/dict');

ensureTauriIcons();

/**
 * Vite plugin that serves Kuromoji MeCab IPADIC dictionary `.dat.gz` files at `/dict/*`
 * during local dev (mirroring `dist-vn/dict/*` in production builds).
 */
function serveKuromojiDictPlugin() {
  return {
    name: 'kotostream-serve-kuromoji-dict',
    configureServer(server) {
      server.middlewares.use('/dict', (req, res, next) => {
        const rel = (req.url || '').split('?')[0].replace(/^\/+/, '');
        if (!rel || rel.includes('..')) return next();
        const fullPath = path.join(kuromojiDictDir, rel);
        if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) {
          return next();
        }
        res.setHeader('Content-Type', 'application/octet-stream');
        fs.createReadStream(fullPath).pipe(res);
      });
    },
  };
}

const server = await createServer({
  root: vnRootDir,
  envDir: rootDir,
  plugins: [react(), serveKuromojiDictPlugin()],
  server: {
    port: 5179,
    strictPort: true,
  },
});

await server.listen();
server.printUrls();
