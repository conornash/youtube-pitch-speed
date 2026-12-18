// Build script for YouTube Pitch & Speed HQ -> dist/
// Uses `bun build` for fast zero-config bundling of the content script, worklet
// processor, and popup, plus extracts Signalsmith Stretch WASM core and copies
// Rubber Band R3 WASM + generates crisp PNG icons.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIST = path.join(__dirname, 'dist');

function rmrf(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

function mkdirp(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function bundle(entry, outfile, format = 'iife') {
  execFileSync(
    'bun',
    ['build', entry, '--outfile', outfile, '--format', format, '--target', 'browser'],
    { stdio: 'inherit' }
  );
}

// Minimal pure-Node PNG encoder for extension toolbar icons
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function makeIconPng(size) {
  const pixels = Buffer.alloc(size * (size * 4 + 1));
  const r = size * 0.22;
  const cx = size / 2;
  const cy = size / 2;

  for (let y = 0; y < size; y++) {
    const rowStart = y * (size * 4 + 1);
    pixels[rowStart] = 0; // filter: None
    for (let x = 0; x < size; x++) {
      const idx = rowStart + 1 + x * 4;
      // Rounded square SDF
      const qx = Math.abs(x + 0.5 - cx) - (size / 2 - r);
      const qy = Math.abs(y + 0.5 - cy) - (size / 2 - r);
      const dist = Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
      if (dist > 0.5) {
        pixels[idx] = 0; pixels[idx + 1] = 0; pixels[idx + 2] = 0; pixels[idx + 3] = 0;
        continue;
      }
      const alpha = Math.max(0, Math.min(1, 0.5 - dist));
      // Deep studio blue-indigo background
      let R = 24, G = 42, B = 84;
      const ny = (y + 0.5) / size;
      const nx = (x + 0.5) / size;
      // Subtle vertical gradient
      R = Math.round(20 + 28 * (1 - ny));
      G = Math.round(35 + 65 * (1 - ny));
      B = Math.round(78 + 145 * (1 - ny));

      // Up/down pitch chevrons + center waveform bar in crisp white
      const inUpperChevron =
        ny > 0.22 && ny < 0.44 && Math.abs(Math.abs(nx - 0.5) - (ny - 0.24) * 0.95) < 0.065;
      const inLowerChevron =
        ny > 0.56 && ny < 0.78 && Math.abs(Math.abs(nx - 0.5) - (0.76 - ny) * 0.95) < 0.065;
      const inCenterBar =
        Math.abs(ny - 0.5) < 0.045 && Math.abs(nx - 0.5) < 0.26;

      if (inUpperChevron || inLowerChevron || inCenterBar) {
        R = 242; G = 246; B = 255;
      }

      pixels[idx] = R;
      pixels[idx + 1] = G;
      pixels[idx + 2] = B;
      pixels[idx + 3] = Math.round(alpha * 255);
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;

  const idat = zlib.deflateSync(pixels, { level: 9 });
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function buildSignalsmithCore(outfile) {
  const src = fs.readFileSync(
    path.join(__dirname, 'node_modules/signalsmith-stretch/SignalsmithStretch.mjs'),
    'utf8'
  );
  const lines = src.split('\n');
  // Lines 3..16 are the self-contained Emscripten WASM factory `var SignalsmithStretch = ...`
  const core = lines.slice(2, 16).join('\n');
  if (!core.includes('var SignalsmithStretch =') || !core.includes('readyPromise')) {
    throw new Error('Unexpected SignalsmithStretch.mjs structure; refusing to emit broken core');
  }
  const wrapped = `// Signalsmith Stretch 1.3.2 WASM core (MIT License, Geraint Luff)\n${core}\nglobalThis.SignalsmithStretchFactory = SignalsmithStretch;\n`;
  fs.writeFileSync(outfile, wrapped, 'utf8');
}

function main() {
  rmrf(DIST);
  mkdirp(path.join(DIST, 'worklet'));
  mkdirp(path.join(DIST, 'popup'));
  mkdirp(path.join(DIST, 'background'));
  mkdirp(path.join(DIST, 'icons'));

  // 1. Copy manifest
  fs.copyFileSync(path.join(__dirname, 'src/manifest.json'), path.join(DIST, 'manifest.json'));

  // 2. Bundle content script, worklet processor, background SW, popup JS
  bundle(path.join(__dirname, 'src/content/index.js'), path.join(DIST, 'content.js'), 'iife');
  bundle(path.join(__dirname, 'src/worklet/processor.js'), path.join(DIST, 'worklet/processor.js'), 'iife');
  bundle(path.join(__dirname, 'src/background/sw.js'), path.join(DIST, 'background/sw.js'), 'esm');
  bundle(path.join(__dirname, 'src/popup/popup.js'), path.join(DIST, 'popup/popup.js'), 'esm');

  // 3. Copy popup HTML/CSS
  fs.copyFileSync(path.join(__dirname, 'src/popup/popup.html'), path.join(DIST, 'popup/popup.html'));
  fs.copyFileSync(path.join(__dirname, 'src/popup/popup.css'), path.join(DIST, 'popup/popup.css'));

  // 4. Emit DSP WASM assets into dist/worklet/
  buildSignalsmithCore(path.join(DIST, 'worklet/signalsmith-core.js'));
  fs.copyFileSync(
    path.join(__dirname, 'node_modules/rubberband-wasm/dist/rubberband.wasm'),
    path.join(DIST, 'worklet/rubberband.wasm')
  );

  // 5. Generate PNG icons
  for (const sz of [16, 48, 128]) {
    fs.writeFileSync(path.join(DIST, `icons/icon${sz}.png`), makeIconPng(sz));
  }

  console.log('Built extension into dist/');
}

main();
