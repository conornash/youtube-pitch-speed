// Phase 0 Objective DSP Benchmark
// Compares Rubber Band R3 (PitchHighQuality vs PitchHighConsistency) and
// Signalsmith Stretch 1.3.2 (default vs 40ms) inside Node using the exact WASM
// binaries that ship in the Chrome extension.

import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

import { computeOnePassParams, ENGINES } from '../src/shared/dsp-math.js';
import { LookaheadLimiter } from '../src/worklet/limiter.js';
import { instantiateRubberBandWasm, RubberBandR3Engine } from '../src/worklet/rb-engine.js';
import { SignalsmithEngine } from '../src/worklet/ss-engine.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const SR = 48000;
const BLOCK = 128;

// Load rubberband.wasm directly from node_modules
const rbWasmBytes = fs.readFileSync(
  path.join(ROOT, 'node_modules/rubberband-wasm/dist/rubberband.wasm')
);

// Extract Signalsmith Stretch Emscripten factory (lines 3..16 of SignalsmithStretch.mjs)
const ssRaw = fs.readFileSync(
  path.join(ROOT, 'node_modules/signalsmith-stretch/SignalsmithStretch.mjs'),
  'utf8'
);
const ssLines = ssRaw.split('\n');
const ssFactorySrc = ssLines.slice(2, 16).join('\n') + '\nSignalsmithStretch;';
const SignalsmithStretchFactory = vm.runInNewContext(ssFactorySrc, {
  console,
  TextDecoder,
  TextEncoder,
  WebAssembly,
  Float32Array,
  Int32Array,
  Uint8Array,
  Uint32Array,
  ArrayBuffer,
  URL,
  performance,
});

// Simple radix-2 FFT for spectral analysis
function fftMagDb(samples) {
  const N = samples.length;
  const re = new Float64Array(N);
  const im = new Float64Array(N);
  // Hann window
  for (let i = 0; i < N; i++) {
    const w = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (N - 1)));
    re[i] = samples[i] * w;
  }
  // Bit-reversal
  for (let i = 1, j = 0; i < N; i++) {
    let bit = N >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let len = 2; len <= N; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wRe = Math.cos(ang);
    const wIm = Math.sin(ang);
    for (let i = 0; i < N; i += len) {
      let curRe = 1;
      let curIm = 0;
      for (let j = 0; j < len >> 1; j++) {
        const uRe = re[i + j];
        const uIm = im[i + j];
        const vRe = re[i + j + (len >> 1)] * curRe - im[i + j + (len >> 1)] * curIm;
        const vIm = re[i + j + (len >> 1)] * curIm + im[i + j + (len >> 1)] * curRe;
        re[i + j] = uRe + vRe;
        im[i + j] = uIm + vIm;
        re[i + j + (len >> 1)] = uRe - vRe;
        im[i + j + (len >> 1)] = uIm - vIm;
        const nextRe = curRe * wRe - curIm * wIm;
        curIm = curRe * wIm + curIm * wRe;
        curRe = nextRe;
      }
    }
  }
  const half = N >> 1;
  const mag = new Float64Array(half);
  for (let i = 0; i < half; i++) {
    mag[i] = Math.hypot(re[i], im[i]);
  }
  return mag;
}

// Measure fundamental peak frequency with parabolic log-magnitude interpolation + SNR around harmonics
function measurePitchAndSnr(signal, expectedF0, numHarmonics = 3) {
  const N = 16384;
  const start = signal.length - N - 2048;
  const slice = signal.subarray(start, start + N);
  const mag = fftMagDb(slice);

  // Search +/- 15% around expectedF0
  const minBin = Math.max(2, Math.floor(((expectedF0 * 0.85) * N) / SR));
  const maxBin = Math.min(mag.length - 3, Math.ceil(((expectedF0 * 1.15) * N) / SR));
  let peakBin = minBin;
  for (let b = minBin + 1; b <= maxBin; b++) {
    if (mag[b] > mag[peakBin]) peakBin = b;
  }
  const y0 = Math.log(mag[peakBin - 1] + 1e-12);
  const y1 = Math.log(mag[peakBin] + 1e-12);
  const y2 = Math.log(mag[peakBin + 1] + 1e-12);
  const delta = 0.5 * (y0 - y2) / (y0 - 2 * y1 + y2 || 1);
  const measuredHz = ((peakBin + delta) * SR) / N;
  const errorCents = 1200 * Math.log2(measuredHz / expectedF0);

  // Signal power = bins within +/- 3 bins of each expected harmonic
  let sigPow = 0;
  let totalPow = 0;
  const isHarmonic = new Uint8Array(mag.length);
  for (let h = 1; h <= numHarmonics; h++) {
    const center = Math.round(((measuredHz * h) * N) / SR);
    for (let b = Math.max(0, center - 4); b <= Math.min(mag.length - 1, center + 4); b++) {
      isHarmonic[b] = 1;
    }
  }
  for (let b = 4; b < mag.length; b++) {
    const p = mag[b] * mag[b];
    totalPow += p;
    if (isHarmonic[b]) sigPow += p;
  }
  const noisePow = Math.max(1e-18, totalPow - sigPow);
  const snrDb = 10 * Math.log10(sigPow / noisePow);
  return { measuredHz, errorCents, snrDb };
}

// Generate synthetic vocal-like formant signal: buzz of harmonics shaped by resonant formant at formantHz
function makeFormantSignal(totalSamples, f0Hz, formantHz, speed) {
  const out = new Float32Array(totalSamples);
  // Resampled by `speed`: every harmonic is multiplied by `speed`
  const f0 = f0Hz * speed;
  const fPeak = formantHz * speed;
  const bw = fPeak / 6; // Q = 6
  const maxH = Math.floor((SR * 0.45) / f0);
  const amps = [];
  let sumA = 0;
  for (let h = 1; h <= maxH; h++) {
    const fh = h * f0;
    // Lorentzian formant peak centered at fPeak
    const d = (fh - fPeak) / (bw * 0.5);
    const a = 1 / Math.sqrt(1 + d * d);
    amps.push({ h, fh, a });
    sumA += a;
  }
  const scale = 0.7 / (sumA * 0.35 + 1e-6);
  for (let i = 0; i < totalSamples; i++) {
    const t = i / SR;
    let v = 0;
    for (let k = 0; k < amps.length; k++) {
      v += amps[k].a * Math.sin(2 * Math.PI * amps[k].fh * t + k * 0.7);
    }
    out[i] = v * scale;
  }
  return out;
}

// Measure spectral centroid of the harmonic envelope (proxy for formant center frequency)
function measureSpectralCentroid(signal, minHz = 300, maxHz = 3500) {
  const N = 16384;
  const start = signal.length - N - 2048;
  const mag = fftMagDb(signal.subarray(start, start + N));
  const bMin = Math.floor((minHz * N) / SR);
  const bMax = Math.min(mag.length - 1, Math.ceil((maxHz * N) / SR));
  let num = 0;
  let den = 0;
  for (let b = bMin; b <= bMax; b++) {
    const f = (b * SR) / N;
    const p = mag[b] * mag[b];
    num += f * p;
    den += p;
  }
  return den > 0 ? num / den : 0;
}

function runStream(engine, inL, inR, params, useLimiter = false) {
  engine.reset();
  engine.setParams(params);
  const limiter = useLimiter ? new LookaheadLimiter(SR, -0.3, 5.0, 60.0) : null;
  const N = inL.length;
  const outL = new Float32Array(N);
  const outR = new Float32Array(N);
  const qInL = new Float32Array(BLOCK);
  const qInR = new Float32Array(BLOCK);
  const qOutL = new Float32Array(BLOCK);
  const qOutR = new Float32Array(BLOCK);

  const t0 = performance.now();
  let blocks = 0;
  for (let off = 0; off + BLOCK <= N; off += BLOCK) {
    qInL.set(inL.subarray(off, off + BLOCK));
    qInR.set(inR.subarray(off, off + BLOCK));
    engine.process(qInL, qInR, qOutL, qOutR, BLOCK);
    if (limiter) limiter.processInPlace(qOutL, qOutR, BLOCK);
    outL.set(qOutL, off);
    outR.set(qOutR, off);
    blocks++;
  }
  const elapsedMs = performance.now() - t0;
  return { outL, outR, msPerBlock: elapsedMs / blocks, underruns: engine.underruns };
}

async function main() {
  const rbWasm = await instantiateRubberBandWasm(rbWasmBytes);
  const ssMod1 = await SignalsmithStretchFactory();
  const ssMod2 = await SignalsmithStretchFactory();

  const engines = [
    { name: 'R3-HQ (Standard)', eng: new RubberBandR3Engine(rbWasm, SR, { pitchMode: 'quality' }) },
    { name: 'R3-HC (Standard)', eng: new RubberBandR3Engine(rbWasm, SR, { pitchMode: 'consistency' }) },
    { name: 'Signalsmith-120ms', eng: new SignalsmithEngine(ssMod1, SR, {}) },
    { name: 'Signalsmith-40ms', eng: new SignalsmithEngine(ssMod2, SR, { blockMs: 40, intervalMs: 10 }) },
  ];

  console.log('=== LATENCY ===');
  for (const { name, eng } of engines) {
    console.log(`${name.padEnd(20)} latency=${eng.latencySamples} samples (${(eng.latencySamples * 1000 / SR).toFixed(1)} ms)`);
  }

  console.log('\n=== TEST 1: PITCH ACCURACY (CENTS) & HARMONIC SNR (dB) ===');
  const cases = [
    { label: '0.75x /  0st', speed: 0.75, semitones: 0 },
    { label: '0.50x /  0st', speed: 0.50, semitones: 0 },
    { label: '1.00x / +3st', speed: 1.00, semitones: 3 },
    { label: '1.00x / -5st', speed: 1.00, semitones: -5 },
    { label: '0.75x / -3st', speed: 0.75, semitones: -3 },
    { label: '0.75x / +5st', speed: 0.75, semitones: 5 },
  ];

  const totalN = SR * 2; // 2 seconds
  const baseF0 = 440;

  for (const c of cases) {
    const inL = new Float32Array(totalN);
    const inR = new Float32Array(totalN);
    for (let i = 0; i < totalN; i++) {
      const t = i / SR;
      const f = baseF0 * c.speed;
      // 3-harmonic musical tone
      const v = 0.45 * Math.sin(2 * Math.PI * f * t)
              + 0.25 * Math.sin(2 * Math.PI * 2 * f * t + 0.4)
              + 0.15 * Math.sin(2 * Math.PI * 3 * f * t + 1.1);
      inL[i] = v;
      inR[i] = v;
    }
    const expectedF0 = baseF0 * Math.pow(2, c.semitones / 12);
    console.log(`\nCase ${c.label} (expected f0 = ${expectedF0.toFixed(2)} Hz):`);
    for (const { name, eng } of engines) {
      const params = computeOnePassParams({
        enabled: true,
        speed: c.speed,
        semitones: c.semitones,
        cents: 0,
        formantPreserve: false,
        engine: name.startsWith('R3') ? ENGINES.R3 : ENGINES.SIGNALSMITH,
      });
      const res = runStream(eng, inL, inR, params, false);
      const m = measurePitchAndSnr(res.outL, expectedF0, 3);
      console.log(
        `  ${name.padEnd(20)} err=${m.errorCents.toFixed(2).padStart(7)} cents | SNR=${m.snrDb.toFixed(1).padStart(5)} dB | cpu=${res.msPerBlock.toFixed(3)} ms/blk (${(res.msPerBlock / 2.667 * 100).toFixed(1)}%) | underruns=${res.underruns}`
      );
    }
  }

  console.log('\n=== TEST 2: FORMANT PRESERVATION (Original formant = 1200 Hz) ===');
  const fCases = [
    { label: '0.75x / +5st (formant OFF)', speed: 0.75, semitones: 5, formantPreserve: false },
    { label: '0.75x / +5st (formant ON )', speed: 0.75, semitones: 5, formantPreserve: true },
    { label: '0.50x / +4st (formant ON )', speed: 0.50, semitones: 4, formantPreserve: true },
    { label: '0.50x /  0st (formant ON )', speed: 0.50, semitones: 0, formantPreserve: true },
  ];
  const refSig = makeFormantSignal(totalN, 150, 1200, 1.0);
  const refCentroid = measureSpectralCentroid(refSig);
  console.log(`Reference unshifted centroid: ${refCentroid.toFixed(1)} Hz`);

  for (const fc of fCases) {
    const sig = makeFormantSignal(totalN, 150, 1200, fc.speed);
    console.log(`\nCase ${fc.label}:`);
    for (const { name, eng } of engines) {
      const params = computeOnePassParams({
        enabled: true,
        speed: fc.speed,
        semitones: fc.semitones,
        cents: 0,
        formantPreserve: fc.formantPreserve,
        engine: name.startsWith('R3') ? ENGINES.R3 : ENGINES.SIGNALSMITH,
      });
      const res = runStream(eng, sig, sig, params, false);
      const cent = measureSpectralCentroid(res.outL);
      const ratio = cent / refCentroid;
      console.log(`  ${name.padEnd(20)} centroid=${cent.toFixed(1).padStart(6)} Hz (${(12 * Math.log2(ratio)).toFixed(2).padStart(6)} st vs orig)`);
    }
  }

  console.log('\n=== TEST 3: DYNAMIC PARAMETER SWEEP GLITCH CHECK ===');
  const sweepN = SR * 1.5;
  const tone = new Float32Array(sweepN);
  for (let i = 0; i < sweepN; i++) tone[i] = 0.5 * Math.sin(2 * Math.PI * 440 * (i / SR));
  for (const { name, eng } of engines) {
    eng.reset();
    let maxStep = 0;
    const qIn = new Float32Array(BLOCK);
    const qOutL = new Float32Array(BLOCK);
    const qOutR = new Float32Array(BLOCK);
    let prev = 0;
    for (let off = 0, b = 0; off + BLOCK <= sweepN; off += BLOCK, b++) {
      const semi = Math.floor(b / 40) % 5; // step semitone every ~107 ms
      const params = computeOnePassParams({
        enabled: true,
        speed: 0.85,
        semitones: semi,
        cents: 0,
        formantPreserve: true,
        engine: name.startsWith('R3') ? ENGINES.R3 : ENGINES.SIGNALSMITH,
      });
      eng.setParams(params);
      qIn.set(tone.subarray(off, off + BLOCK));
      eng.process(qIn, qIn, qOutL, qOutR, BLOCK);
      if (b > 40) {
        for (let i = 0; i < BLOCK; i++) {
          const d = Math.abs(qOutL[i] - prev);
          if (d > maxStep) maxStep = d;
          prev = qOutL[i];
        }
      } else {
        prev = qOutL[BLOCK - 1];
      }
    }
    console.log(`  ${name.padEnd(20)} max sample delta during live step=${maxStep.toFixed(4)} | underruns=${eng.underruns}`);
  }

  console.log('\n=== TEST 4: LOOKAHEAD LIMITER PEAK PROTECTION ===');
  const hot = new Float32Array(totalN);
  for (let i = 0; i < totalN; i++) {
    const t = i / SR;
    // Hot -0.5 dBFS multi-tone mix
    const v = 0.52 * Math.sin(2 * Math.PI * 220 * t)
            + 0.30 * Math.sin(2 * Math.PI * 330 * t)
            + 0.25 * Math.sin(2 * Math.PI * 554.37 * t);
    hot[i] = Math.max(-0.94, Math.min(0.94, v));
  }
  const hotParams = computeOnePassParams({
    enabled: true, speed: 0.8, semitones: 3, cents: 0, formantPreserve: true, engine: ENGINES.R3,
  });
  const rawRes = runStream(engines[0].eng, hot, hot, hotParams, false);
  const limRes = runStream(engines[0].eng, hot, hot, hotParams, true);
  let rawPeak = 0, limPeak = 0;
  for (let i = 0; i < rawRes.outL.length; i++) {
    const a = Math.abs(rawRes.outL[i]); if (a > rawPeak) rawPeak = a;
    const b = Math.abs(limRes.outL[i]); if (b > limPeak) limPeak = b;
  }
  console.log(`  Raw peak (no limiter):   ${rawPeak.toFixed(4)} (${(20 * Math.log10(rawPeak)).toFixed(2)} dBFS)`);
  console.log(`  Limited peak (-0.3dBFS): ${limPeak.toFixed(4)} (${(20 * Math.log10(limPeak)).toFixed(2)} dBFS)`);

  for (const { eng } of engines) eng.destroy();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
