// AudioWorkletProcessor hosting Rubber Band R3 ("Finer") + Signalsmith Stretch 1.3.2
// + transparent stereo lookahead true-peak limiter.
//
// Loaded after worklet/signalsmith-core.js (which attaches globalThis.SignalsmithStretchFactory).
// Receives rubberband.wasm bytes via port message `{ type: 'init', rbWasmBytes }`.

import { ENGINES } from '../shared/dsp-math.js';
import { LookaheadLimiter } from './limiter.js';
import { instantiateRubberBandWasm, RubberBandR3Engine } from './rb-engine.js';
import { SignalsmithEngine } from './ss-engine.js';

const BLOCK = 128;

class YoutubeStretchProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super(options);

    this.rbEngine = null;
    this.ssEngine = null;
    this.activeEngineName = ENGINES.R3;
    this.requestedEngineName = ENGINES.R3;
    this.bypass = true;

    this.params = {
      bypass: true,
      workletPitchScale: 1.0,
      workletSemitones: 0,
      rbFormantPreserved: false,
      rbFormantScale: 0.0,
      ssFormantCompensation: false,
      ssFormantSemitones: 0,
      ssFormantBaseHz: 0,
      engine: ENGINES.R3,
    };

    // Transparent -0.3 dBFS stereo lookahead peak limiter (5 ms lookahead, 60 ms release)
    this.limiter = new LookaheadLimiter(sampleRate, -0.3, 5.0, 60.0);

    // Scratch buffers (zero per-quantum allocation)
    this.inL = new Float32Array(BLOCK);
    this.inR = new Float32Array(BLOCK);
    this.wetL = new Float32Array(BLOCK);
    this.wetR = new Float32Array(BLOCK);

    // 1-block linear fade-in after engine switch or seek flush to prevent clicks
    this.fadeInRemaining = 0;
    this.fadeInTotal = BLOCK;
    this.blockCounter = 0;

    this.port.onmessage = (e) => this._onMessage(e.data);
  }

  async _onMessage(msg) {
    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'init') {
      await this._initEngines(msg.rbWasmBytes);
      return;
    }

    if (msg.type === 'params') {
      this._applyParams(msg.params);
      return;
    }

    if (msg.type === 'flush') {
      this._flush();
      return;
    }
  }

  async _initEngines(rbWasmBytes) {
    const errors = {};

    // 1. Instantiate Rubber Band R3 WASM
    if (rbWasmBytes) {
      try {
        const rbWasm = await instantiateRubberBandWasm(rbWasmBytes);
        this.rbEngine = new RubberBandR3Engine(rbWasm, sampleRate, {
          pitchMode: 'quality',
          windowShort: false,
        });
      } catch (err) {
        errors.r3 = String(err?.message || err);
      }
    }

    // 2. Instantiate Signalsmith Stretch 1.3.2 WASM
    if (typeof globalThis.SignalsmithStretchFactory === 'function') {
      try {
        const ssMod = await globalThis.SignalsmithStretchFactory();
        this.ssEngine = new SignalsmithEngine(ssMod, sampleRate, {});
      } catch (err) {
        errors.signalsmith = String(err?.message || err);
      }
    }

    this._selectEngine(this.requestedEngineName, false);
    this._syncEngineParams();
    this._postStatus(errors);
  }

  _selectEngine(preferred, fade = true) {
    this.requestedEngineName = preferred;
    let next = preferred;
    if (next === ENGINES.R3 && !this.rbEngine && this.ssEngine) {
      next = ENGINES.SIGNALSMITH;
    } else if (next === ENGINES.SIGNALSMITH && !this.ssEngine && this.rbEngine) {
      next = ENGINES.R3;
    }

    if (next !== this.activeEngineName) {
      this.activeEngineName = next;
      const eng = this._currentEngine();
      if (eng) {
        eng.reset();
        eng.setParams(this.params);
      }
      this.limiter.reset();
      if (fade) this.fadeInRemaining = this.fadeInTotal;
    }
  }

  _currentEngine() {
    if (this.activeEngineName === ENGINES.R3) return this.rbEngine;
    if (this.activeEngineName === ENGINES.SIGNALSMITH) return this.ssEngine;
    return null;
  }

  _syncEngineParams() {
    if (this.rbEngine) this.rbEngine.setParams(this.params);
    if (this.ssEngine) this.ssEngine.setParams(this.params);
  }

  _applyParams(p) {
    if (!p) return;
    const wasBypass = this.bypass;
    this.params = p;
    this.bypass = Boolean(p.bypass);

    if (p.engine) {
      this._selectEngine(p.engine, !wasBypass && !this.bypass);
    }

    this._syncEngineParams();

    // When waking from bypass, reset engine & limiter so no stale tail bleeds in
    if (wasBypass && !this.bypass) {
      const eng = this._currentEngine();
      if (eng) {
        eng.reset();
        eng.setParams(this.params);
      }
      this.limiter.reset();
      this.fadeInRemaining = this.fadeInTotal;
    }

    this._postStatus();
  }

  _flush() {
    const eng = this._currentEngine();
    if (eng) {
      eng.reset();
      eng.setParams(this.params);
    }
    this.limiter.reset();
    this.fadeInRemaining = this.fadeInTotal;
  }

  _postStatus(errors) {
    const eng = this._currentEngine();
    const totalLatencySamples = eng
      ? eng.latencySamples + this.limiter.latencySamples
      : 0;
    this.port.postMessage({
      type: 'status',
      readyEngines: {
        [ENGINES.R3]: Boolean(this.rbEngine),
        [ENGINES.SIGNALSMITH]: Boolean(this.ssEngine),
      },
      activeEngine: eng ? this.activeEngineName : null,
      sampleRate,
      latencyMs: Math.round((totalLatencySamples * 1000) / sampleRate),
      underruns: eng ? eng.underruns : 0,
      errors: errors && Object.keys(errors).length ? errors : undefined,
    });
  }

  process(inputs, outputs) {
    const input = inputs[0];
    const output = outputs[0];
    if (!output || output.length === 0) return true;

    const outL = output[0];
    const outR = output[1] || null;
    const count = outL.length;

    if (!input || input.length === 0 || !input[0]) {
      outL.fill(0);
      if (outR) outR.fill(0);
      return true;
    }

    const srcL = input[0];
    const srcR = input[1] || input[0];

    const eng = this._currentEngine();
    if (this.bypass || !eng || count > BLOCK) {
      outL.set(srcL);
      if (outR) outR.set(srcR);
      return true;
    }

    // Copy input (guards against aliased input/output buffers)
    this.inL.set(srcL);
    this.inR.set(srcR);

    eng.process(this.inL, this.inR, this.wetL, this.wetR, count);
    this.limiter.processInPlace(this.wetL, this.wetR, count);

    if (this.fadeInRemaining > 0) {
      const total = this.fadeInTotal;
      for (let i = 0; i < count; i++) {
        if (this.fadeInRemaining > 0) {
          const g = 1.0 - this.fadeInRemaining / total;
          this.wetL[i] *= g;
          this.wetR[i] *= g;
          this.fadeInRemaining--;
        }
      }
    }

    outL.set(this.wetL.subarray(0, count));
    if (outR) outR.set(this.wetR.subarray(0, count));

    // Periodic lightweight telemetry (~every 2.7 seconds)
    this.blockCounter++;
    if ((this.blockCounter & 1023) === 0) {
      this._postStatus();
    }

    return true;
  }
}

registerProcessor('youtube-stretch-processor', YoutubeStretchProcessor);
