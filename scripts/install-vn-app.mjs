import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const homeDir = os.homedir();

console.log('1/3 Building KotoStream VN frontend (dist-vn/)…');
execFileSync(process.execPath, [path.join(__dirname, 'build-vn.mjs')], {
  cwd: rootDir,
  stdio: 'inherit',
});

console.log('2/3 Compiling standalone release binary with embedded assets (custom-protocol)…');
execFileSync(
  'cargo',
  [
    'build',
    '--release',
    '--features',
    'custom-protocol',
    '--manifest-path',
    path.join(rootDir, 'src-tauri/Cargo.toml'),
  ],
  {
    cwd: rootDir,
    stdio: 'inherit',
  }
);

console.log('3/3 Installing binary, icon, and desktop launcher entry…');
const binDir = path.join(homeDir, '.local/bin');
const iconDir = path.join(homeDir, '.local/share/icons/hicolor/256x256/apps');
const appDir = path.join(homeDir, '.local/share/applications');

fs.mkdirSync(binDir, { recursive: true });
fs.mkdirSync(iconDir, { recursive: true });
fs.mkdirSync(appDir, { recursive: true });

const binarySrc = path.join(rootDir, 'src-tauri/target/release/kotostream-vn');
const binaryDst = path.join(binDir, 'kotostream-vn');
const iconSrc = path.join(rootDir, 'src-tauri/icons/icon.png');
const iconDst = path.join(iconDir, 'kotostream-vn.png');
const desktopDst = path.join(appDir, 'kotostream-vn.desktop');

// Write via temp file + atomic rename so updating while running never hits ETXTBSY
const binaryTmp = `${binaryDst}.tmp`;
fs.copyFileSync(binarySrc, binaryTmp);
fs.chmodSync(binaryTmp, 0o755);
fs.renameSync(binaryTmp, binaryDst);

fs.copyFileSync(iconSrc, iconDst);

const desktopEntry = `[Desktop Entry]
Type=Application
Name=KotoStream VN
Comment=Japanese Visual Novel Sentence Mining & Overlay Client
Exec=${binaryDst}
Icon=kotostream-vn
Terminal=false
Categories=Education;Utility;
StartupWMClass=kotostream-vn
`;
fs.writeFileSync(desktopDst, desktopEntry, 'utf-8');

try {
  execFileSync('update-desktop-database', [appDir], { stdio: 'ignore' });
} catch {
  // Optional on some setups
}

console.log(`✓ Installed KotoStream VN to ${binaryDst}`);
console.log(`✓ Launcher entry written to ${desktopDst}`);
