// Signalsmith Stretch 1.3.2 real-time WASM engine wrapper.
//
// Same interface as RubberBandR3Engine (setParams, process, reset, latencySamples)
// so AudioWorkletProcessor can switch engines cleanly or fall back transparently.

const BLOCK_MAX = 512;

export class SignalsmithEngine {
  /**
   * @param {any} wasmModule  Resolved Emscripten module from SignalsmithStretch()
   * @param {number} sampleRate
   * @param {{ blockMs?: number, intervalMs?: number, tonalityHz?: number }} opts
   */
  constructor(wasmModule, sampleRate, opts = {}) {
    this.core = wasmModule;
    this.sampleRate = sampleRate;
    this.tonalityHz = opts.tonalityHz ?? 8000;

    this.core._main();
    if (opts.blockMs) {
      const blockSamples = Math.round((opts.blockMs * sampleRate) / 1000);
      const intervalSamples = Math.round(((opts.intervalMs ?? opts.blockMs * 0.25) * sampleRate) / 1000);
      const split = opts.splitComputation === false ? 0 : 1;
      this.core._configure(2, blockSamples, intervalSamples, split);
    } else {
      // 120 ms block / 30 ms interval with splitComputation=true so FFT + phase
      // synthesis is spread evenly across AudioWorklet quanta instead of spiking
      // ~1.5 ms inside a single 2.67 ms quantum every 30 ms.
      this.core._configure(
        2,
        Math.round(0.12 * sampleRate),
        Math.round(0.03 * sampleRate),
        1
      );
    }
    this.core._reset();

    this.bufLen = BLOCK_MAX;
    this.bufPtr = this.core._setBuffers(2, this.bufLen);
    this._heapBuf = null;
    this._view = null;

    this.currentSemitones = 0;
    this.currentFormantComp = false;
    this.currentFormantSemi = 0;
    this.currentFormantBaseHz = 0;
    this.underruns = 0;

    this._applyParams();
  }

  _f32() {
    const buf = this.core.HEAP8.buffer;
    if (this._heapBuf !== buf) {
      this._heapBuf = buf;
      this._view = new Float32Array(buf, this.bufPtr, this.bufLen * 4);
    }
    return this._view;
  }

  get latencySamples() {
    return this.core._inputLatency() + this.core._outputLatency();
  }

  reset() {
    this.core._reset();
    this._applyParams();
  }

  _applyParams() {
    this.core._setTransposeSemitones(this.currentSemitones, this.tonalityHz / this.sampleRate);
    this.core._setFormantSemitones(this.currentFormantSemi, this.currentFormantComp ? 1 : 0);
    this.core._setFormantBase(this.currentFormantBaseHz / this.sampleRate);
  }

  setParams({ workletSemitones, ssFormantCompensation, ssFormantSemitones, ssFormantBaseHz = 0 }) {
    let changed = false;
    if (Math.abs(workletSemitones - this.currentSemitones) > 1e-6) {
      this.currentSemitones = workletSemitones;
      changed = true;
    }
    if (ssFormantCompensation !== this.currentFormantComp) {
      this.currentFormantComp = ssFormantCompensation;
      changed = true;
    }
    if (Math.abs(ssFormantSemitones - this.currentFormantSemi) > 1e-6) {
      this.currentFormantSemi = ssFormantSemitones;
      changed = true;
    }
    if (Math.abs(ssFormantBaseHz - this.currentFormantBaseHz) > 1e-6) {
      this.currentFormantBaseHz = ssFormantBaseHz;
      changed = true;
    }
    if (changed) this._applyParams();
  }

  process(inL, inR, outL, outR, count) {
    const view = this._f32();
    const len = this.bufLen;
    view.set(inL.subarray(0, count), 0);
    view.set(inR.subarray(0, count), len);

    this.core._process(count, count);

    const outView = this._f32();
    outL.set(outView.subarray(2 * len, 2 * len + count));
    outR.set(outView.subarray(3 * len, 3 * len + count));
  }

  destroy() {
    // Signalsmith WASM instance owns its static buffers; nothing to free.
  }
}
