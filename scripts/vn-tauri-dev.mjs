import { spawn } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

function waitForServer(url, timeoutMs = 30_000) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const attempt = () => {
      const req = http.get(url, (res) => {
        res.resume();
        resolve();
      });
      req.on('error', () => {
        if (Date.now() - start > timeoutMs) {
          reject(new Error(`Timed out waiting for ${url}`));
          return;
        }
        setTimeout(attempt, 250);
      });
    };
    attempt();
  });
}

const vite = spawn(process.execPath, [path.join(__dirname, 'vn-dev.mjs')], {
  cwd: rootDir,
  stdio: 'inherit',
});

let shuttingDown = false;
const cleanup = () => {
  if (shuttingDown) return;
  shuttingDown = true;
  if (!vite.killed) vite.kill('SIGTERM');
};

process.on('SIGINT', cleanup);
process.on('SIGTERM', cleanup);

try {
  await waitForServer('http://localhost:5179');
  const cargo = spawn(
    'cargo',
    ['run', '--manifest-path', path.join(rootDir, 'src-tauri/Cargo.toml')],
    {
      cwd: rootDir,
      stdio: 'inherit',
    }
  );

  cargo.on('exit', (code) => {
    cleanup();
    process.exit(code ?? 0);
  });
} catch (err) {
  console.error(err);
  cleanup();
  process.exit(1);
}
