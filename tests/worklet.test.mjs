// End-to-end AudioWorkletProcessor verification using the exact built files in dist/worklet/.
// Exercises real Rubber Band R3 WASM + Signalsmith Stretch WASM + LookaheadLimiter inside a
// simulated AudioWorkletGlobalScope.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import { computeOnePassParams, ENGINES } from '../src/shared/dsp-math.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIST_WORKLET = path.resolve(__dirname, '../dist/worklet');
const SR = 48000;
const BLOCK = 128;

function createSimulatedWorkletHost() {
  const registered = new Map();
  class AudioWorkletProcessor {
    constructor() {
      const sent = [];
      this.port = {
        onmessage: null,
        postMessage(msg) {
          sent.push(msg);
        },
        _sent: sent,
      };
    }
  }

  const sandbox = {
    AudioWorkletProcessor,
    registerProcessor(name, cls) {
      registered.set(name, cls);
    },
    sampleRate: SR,
    currentFrame: 0,
    currentTime: 0,
    console,
    TextDecoder,
    TextEncoder,
    WebAssembly,
    Float32Array,
    Float64Array,
    Int32Array,
    Uint8Array,
    Uint32Array,
    ArrayBuffer,
    URL,
    Math,
    Object,
    Boolean,
    Number,
    String,
    Promise,
  };
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;

  const ctx = vm.createContext(sandbox);
  const ssCoreSrc = fs.readFileSync(path.join(DIST_WORKLET, 'signalsmith-core.js'), 'utf8');
  const procSrc = fs.readFileSync(path.join(DIST_WORKLET, 'processor.js'), 'utf8');

  vm.runInContext(ssCoreSrc, ctx, { filename: 'signalsmith-core.js' });
  vm.runInContext(procSrc, ctx, { filename: 'processor.js' });

  const ProcessorClass = registered.get('youtube-stretch-processor');
  assert.ok(ProcessorClass, 'youtube-stretch-processor must register itself');

  const proc = new ProcessorClass({});
  const rbWasmBytes = fs.readFileSync(path.join(DIST_WORKLET, 'rubberband.wasm'));
  return { proc, rbWasmBytes };
}

function measurePeakFreq(samples) {
  const N = 8192;
  const start = samples.length - N - 1024;
  let bestHz = 0;
  let bestMag = 0;
  // Coarse scan 200..900 Hz in 2 Hz steps, then fine scan ±3 Hz in 0.05 Hz steps
  const goertzel = (hz) => {
    const w = (2 * Math.PI * hz) / SR;
    let re = 0;
    let im = 0;
    for (let i = 0; i < N; i++) {
      const win = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (N - 1)));
      const s = samples[start + i] * win;
      re += s * Math.cos(w * i);
      im -= s * Math.sin(w * i);
    }
    return Math.hypot(re, im);
  };
  for (let hz = 200; hz <= 900; hz += 2) {
    const m = goertzel(hz);
    if (m > bestMag) {
      bestMag = m;
      bestHz = hz;
    }
  }
  let fineHz = bestHz;
  let fineMag = bestMag;
  for (let hz = bestHz - 2.5; hz <= bestHz + 2.5; hz += 0.05) {
    const m = goertzel(hz);
    if (m > fineMag) {
      fineMag = m;
      fineHz = hz;
    }
  }
  return fineHz;
}

test('built AudioWorklet initializes both R3 and Signalsmith, passes pitch accuracy, switches engines, and enforces limiter ceiling', async () => {
  const { proc, rbWasmBytes } = createSimulatedWorkletHost();

  // Initialize WASM engines inside the simulated AudioWorkletGlobalScope
  await proc.port.onmessage({
    data: {
      type: 'init',
      rbWasmBytes: rbWasmBytes.buffer.slice(
        rbWasmBytes.byteOffset,
        rbWasmBytes.byteOffset + rbWasmBytes.byteLength
      ),
    },
  });

  const initStatus = proc.port._sent.at(-1);
  assert.equal(initStatus.type, 'status');
  assert.equal(initStatus.readyEngines[ENGINES.R3], true, 'Rubber Band R3 must initialize');
  assert.equal(initStatus.readyEngines[ENGINES.SIGNALSMITH], true, 'Signalsmith must initialize');
  assert.equal(initStatus.activeEngine, ENGINES.R3);
  assert.equal(initStatus.errors, undefined);

  // 1. Bypass must be bit-exact
  const dryInL = new Float32Array(BLOCK).map((_, i) => Math.sin(i * 0.1));
  const dryInR = new Float32Array(BLOCK).map((_, i) => Math.cos(i * 0.1));
  const dryOutL = new Float32Array(BLOCK);
  const dryOutR = new Float32Array(BLOCK);
  proc.process([[dryInL, dryInR]], [[dryOutL, dryOutR]]);
  assert.deepEqual(Array.from(dryOutL), Array.from(dryInL));
  assert.deepEqual(Array.from(dryOutR), Array.from(dryInR));

  // 2. Run Rubber Band R3 at 0.75x speed, +3 semitones on a 440 Hz tone (resampled to 330 Hz)
  const expectedHz = 440 * Math.pow(2, 3 / 12); // 523.251 Hz
  const r3Params = computeOnePassParams({
    enabled: true,
    speed: 0.75,
    semitones: 3,
    cents: 0,
    formantPreserve: true,
    engine: ENGINES.R3,
  });
  await proc.port.onmessage({ data: { type: 'params', params: r3Params } });

  const totalN = SR * 1.2;
  const outR3 = new Float32Array(totalN);
  const inL = new Float32Array(BLOCK);
  const inR = new Float32Array(BLOCK);
  const outL = new Float32Array(BLOCK);
  const outR = new Float32Array(BLOCK);

  let maxR3Peak = 0;
  for (let off = 0; off + BLOCK <= totalN; off += BLOCK) {
    for (let i = 0; i < BLOCK; i++) {
      const t = (off + i) / SR;
      const v = 0.92 * Math.sin(2 * Math.PI * (440 * 0.75) * t);
      inL[i] = v;
      inR[i] = v;
    }
    proc.process([[inL, inR]], [[outL, outR]]);
    for (let i = 0; i < BLOCK; i++) {
      const a = Math.abs(outL[i]);
      if (a > maxR3Peak) maxR3Peak = a;
      assert.ok(Number.isFinite(outL[i]) && Number.isFinite(outR[i]), 'output must be finite');
    }
    outR3.set(outL, off);
  }

  const r3Hz = measurePeakFreq(outR3);
  const r3CentsErr = Math.abs(1200 * Math.log2(r3Hz / expectedHz));
  assert.ok(r3CentsErr < 1.0, `R3 pitch error too high: ${r3CentsErr.toFixed(2)} cents`);
  assert.ok(maxR3Peak <= 0.967, `Limiter failed to clamp peak: ${maxR3Peak}`);
  assert.equal(proc.rbEngine.underruns, 0, 'R3 must have 0 underruns');

  // 3. Switch live to Signalsmith Stretch at 0.75x speed, -4 semitones
  const expectedSsHz = 440 * Math.pow(2, -4 / 12); // 349.228 Hz
  const ssParams = computeOnePassParams({
    enabled: true,
    speed: 0.75,
    semitones: -4,
    cents: 0,
    formantPreserve: true,
    engine: ENGINES.SIGNALSMITH,
  });
  await proc.port.onmessage({ data: { type: 'params', params: ssParams } });
  const swStatus = proc.port._sent.at(-1);
  assert.equal(swStatus.activeEngine, ENGINES.SIGNALSMITH);

  const outSs = new Float32Array(totalN);
  for (let off = 0; off + BLOCK <= totalN; off += BLOCK) {
    for (let i = 0; i < BLOCK; i++) {
      const t = (off + i) / SR;
      const v = 0.6 * Math.sin(2 * Math.PI * (440 * 0.75) * t);
      inL[i] = v;
      inR[i] = v;
    }
    proc.process([[inL, inR]], [[outL, outR]]);
    outSs.set(outL, off);
  }

  const ssHz = measurePeakFreq(outSs);
  const ssCentsErr = Math.abs(1200 * Math.log2(ssHz / expectedSsHz));
  assert.ok(ssCentsErr < 8.0, `Signalsmith pitch error too high: ${ssCentsErr.toFixed(2)} cents`);

  // 4. Seek flush produces finite audio with zero underruns
  await proc.port.onmessage({ data: { type: 'flush' } });
  proc.process([[inL, inR]], [[outL, outR]]);
  for (let i = 0; i < BLOCK; i++) {
    assert.ok(Number.isFinite(outL[i]));
  }
});

test('Signalsmith formant preservation stays free of polyphonic auto-pitch warble across 12s', async () => {
  const { proc, rbWasmBytes } = createSimulatedWorkletHost();
  await proc.port.onmessage({
    data: {
      type: 'init',
      rbWasmBytes: rbWasmBytes.buffer.slice(
        rbWasmBytes.byteOffset,
        rbWasmBytes.byteOffset + rbWasmBytes.byteLength
      ),
    },
  });

  const speed = 0.75;
  const ssParams = computeOnePassParams({
    enabled: true,
    speed,
    semitones: -3,
    cents: 0,
    formantPreserve: true,
    engine: ENGINES.SIGNALSMITH,
  });
  await proc.port.onmessage({ data: { type: 'params', params: ssParams } });

  const totalN = SR * 12;
  const dryL = new Float32Array(totalN);
  const wetOut = new Float32Array(totalN);
  const inL = new Float32Array(BLOCK);
  const inR = new Float32Array(BLOCK);
  const outL = new Float32Array(BLOCK);
  const outR = new Float32Array(BLOCK);

  const chords = [
    [110, 220, 261.63, 329.63, 440],
    [87.31, 174.61, 220, 261.63, 349.23],
    [130.81, 261.63, 329.63, 392, 523.25],
    [98.0, 196.0, 246.94, 293.66, 392],
  ];

  for (let off = 0; off + BLOCK <= totalN; off += BLOCK) {
    for (let i = 0; i < BLOCK; i++) {
      const tOrig = ((off + i) / SR) * speed;
      const ch = chords[Math.floor(tOrig / 2) % chords.length];
      let l = 0;
      let r = 0;
      for (let k = 0; k < ch.length; k++) {
        for (let h = 1; h <= 3; h++) {
          const a = 0.08 / (h * (k === 0 ? 0.7 : 1.1));
          const ph = 2 * Math.PI * ch[k] * h * tOrig;
          l += a * Math.sin(ph);
          r += a * Math.sin(ph + (k % 2 ? 0.35 : -0.35));
        }
      }
      if (tOrig > 2.5) {
        const vNote = [220, 246.94, 261.63, 293.66, 329.63][Math.floor(tOrig * 1.2) % 5];
        const vf = vNote * (1 + 0.008 * Math.sin(2 * Math.PI * 5.5 * tOrig));
        for (let h = 1; h <= 10; h++) {
          const fh = vf * h;
          const d = (fh - 1100) / 180;
          const s = (0.09 / Math.sqrt(1 + d * d)) * Math.sin(2 * Math.PI * fh * tOrig);
          l += s;
          r += s;
        }
      }
      inL[i] = l;
      inR[i] = r;
      dryL[off + i] = l;
    }
    proc.process([[inL, inR]], [[outL, outR]]);
    wetOut.set(outL, off);
  }

  const measureRipple = (sig) => {
    const win = 2400; // 50 ms
    const rms = [];
    for (let o = SR * 4; o + win <= sig.length; o += win) {
      let s = 0;
      for (let i = 0; i < win; i++) s += sig[o + i] ** 2;
      rms.push(Math.sqrt(s / win));
    }
    let sum = 0;
    let maxJump = 0;
    for (let i = 1; i < rms.length; i++) {
      const d = Math.abs(20 * Math.log10((rms[i] + 1e-6) / (rms[i - 1] + 1e-6)));
      sum += d;
      if (d > maxJump) maxJump = d;
    }
    return { avg: sum / (rms.length - 1), maxJump };
  };

  const dryR = measureRipple(dryL);
  const wetR = measureRipple(wetOut);
  // Before fixing formantBase=0, wetR.avg was ~0.70 dB and wetR.maxJump was ~3.9-4.2 dB
  assert.ok(
    wetR.avg < dryR.avg + 0.15,
    `Signalsmith polyphonic RMS ripple too high: wet=${wetR.avg.toFixed(2)} dB vs dry=${dryR.avg.toFixed(2)} dB`
  );
  assert.ok(
    wetR.maxJump < dryR.maxJump + 0.75,
    `Signalsmith polyphonic max jump too high: wet=${wetR.maxJump.toFixed(2)} dB vs dry=${dryR.maxJump.toFixed(2)} dB`
  );
});
