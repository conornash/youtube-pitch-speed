// Rubber Band Library v3 (R3 "Finer") real-time WASM engine wrapper.
//
// Designed for zero per-quantum heap allocations inside AudioWorkletProcessor:
//   - Pre-allocates WASM input/output channel pointers once at init
//   - Primes with preferredStartPad + reserves a small output cushion so 128-frame
//     AudioWorklet quanta never underrun
//   - Supports live pitchScale and formantScale updates

// RubberBandOption bit flags (from rubberband-wasm v3.3.0 / RubberBandStretcher.h)
export const RB_OPT = Object.freeze({
  ProcessRealTime: 0x00000001,
  TransientsCrisp: 0x00000000,
  TransientsMixed: 0x00000100,
  TransientsSmooth: 0x00000200,
  DetectorCompound: 0x00000000,
  PhaseLaminar: 0x00000000,
  ThreadingNever: 0x00010000,
  WindowStandard: 0x00000000,
  WindowShort: 0x00100000,
  FormantShifted: 0x00000000,
  FormantPreserved: 0x01000000,
  PitchHighSpeed: 0x00000000,
  PitchHighQuality: 0x02000000,
  PitchHighConsistency: 0x04000000,
  ChannelsApart: 0x00000000,
  ChannelsTogether: 0x10000000,
  EngineFaster: 0x00000000,
  EngineFiner: 0x20000000,
});

const MAX_BLOCK = 512;
const RING_CAP = 32768; // power of 2
const RING_MASK = RING_CAP - 1;

export async function instantiateRubberBandWasm(wasmBytes) {
  const heap = { HEAP8: null, HEAPF32: null, HEAPU32: null };
  let wasmExports = null;

  const refreshHeap = () => {
    const buf = wasmExports.memory.buffer;
    heap.HEAP8 = new Uint8Array(buf);
    heap.HEAPF32 = new Float32Array(buf);
    heap.HEAPU32 = new Uint32Array(buf);
  };

  const noopErr = () => 52;
  const result = await WebAssembly.instantiate(wasmBytes, {
    env: {
      emscripten_notify_memory_growth: () => refreshHeap(),
    },
    wasi_snapshot_preview1: {
      proc_exit: noopErr,
      fd_read: noopErr,
      fd_write: () => 0,
      fd_seek: noopErr,
      fd_close: noopErr,
      environ_sizes_get: () => 0,
      environ_get: () => 0,
      clock_time_get: () => 0,
    },
  });

  const instance = result.instance || result;
  wasmExports = instance.exports;
  refreshHeap();
  if (typeof wasmExports._initialize === 'function') {
    wasmExports._initialize();
  }
  return { exports: wasmExports, heap, refreshHeap };
}

export class RubberBandR3Engine {
  /**
   * @param {{ exports: any, heap: any, refreshHeap: () => void }} wasm
   * @param {number} sampleRate
   * @param {{ pitchMode?: 'quality' | 'consistency', windowShort?: boolean }} opts
   */
  constructor(wasm, sampleRate, opts = {}) {
    this.wasm = wasm;
    this.ex = wasm.exports;
    this.sampleRate = sampleRate;
    this.channels = 2;

    const pitchFlag = opts.pitchMode === 'consistency'
      ? RB_OPT.PitchHighConsistency
      : RB_OPT.PitchHighQuality;
    const windowFlag = opts.windowShort ? RB_OPT.WindowShort : RB_OPT.WindowStandard;

    // R3 Finer + RealTime + Stereo ChannelsTogether + ThreadingNever (single-threaded WASM)
    this.baseOptions =
      RB_OPT.ProcessRealTime |
      RB_OPT.EngineFiner |
      RB_OPT.ChannelsTogether |
      RB_OPT.ThreadingNever |
      windowFlag |
      pitchFlag;

    this.state = this.ex.rb_new(sampleRate, 2, this.baseOptions, 1.0, 1.0);
    this.ex.rb_set_max_process_size(this.state, MAX_BLOCK);

    // Pre-allocate WASM scratch buffers (2 input channels, 2 output channels, + pointer arrays)
    this.inPtrL = this.ex.wasm_malloc(MAX_BLOCK * 4);
    this.inPtrR = this.ex.wasm_malloc(MAX_BLOCK * 4);
    this.outPtrL = this.ex.wasm_malloc(MAX_BLOCK * 4);
    this.outPtrR = this.ex.wasm_malloc(MAX_BLOCK * 4);
    this.inArrPtr = this.ex.wasm_malloc(8);
    this.outArrPtr = this.ex.wasm_malloc(8);

    this.wasm.refreshHeap();
    this.wasm.heap.HEAPU32[this.inArrPtr >> 2] = this.inPtrL;
    this.wasm.heap.HEAPU32[(this.inArrPtr >> 2) + 1] = this.inPtrR;
    this.wasm.heap.HEAPU32[this.outArrPtr >> 2] = this.outPtrL;
    this.wasm.heap.HEAPU32[(this.outArrPtr >> 2) + 1] = this.outPtrR;

    // Output ring buffer to absorb Rubber Band's internal hop quantization
    this.ringL = new Float32Array(RING_CAP);
    this.ringR = new Float32Array(RING_CAP);
    this.ringRead = 0;
    this.ringWrite = 0;

    this.currentPitchScale = 1.0;
    this.currentFormantPreserved = false;
    this.currentFormantScale = 0.0;
    this.underruns = 0;

    this.reset();
  }

  get ringAvail() {
    return (this.ringWrite - this.ringRead) & RING_MASK;
  }

  get latencySamples() {
    return this.ex.rb_get_start_delay(this.state) + 512;
  }

  reset() {
    this.ex.rb_reset(this.state);
    this.ex.rb_set_time_ratio(this.state, 1.0);
    this.ex.rb_set_pitch_scale(this.state, this.currentPitchScale);
    this.ex.rb_set_formant_option(
      this.state,
      this.currentFormantPreserved ? RB_OPT.FormantPreserved : RB_OPT.FormantShifted
    );
    this.ex.rb_set_formant_scale(this.state, this.currentFormantScale);

    this.ringRead = 0;
    this.ringWrite = 0;

    // Prime with preferredStartPad silent frames, discard startDelay, and build a
    // 512-sample (~10.7 ms) output cushion so 128-frame reads never starve across
    // arbitrary pitchScale hops.
    const startPad = this.ex.rb_get_preferred_start_pad(this.state);
    const startDelay = this.ex.rb_get_start_delay(this.state);

    this._feedSilence(startPad);
    let discarded = 0;
    let guard = 0;
    while (discarded < startDelay && guard < 250) {
      const avail = this.ex.rb_available(this.state);
      if (avail > 0) {
        const take = Math.min(avail, MAX_BLOCK, startDelay - discarded);
        this.ex.rb_retrieve(this.state, this.outArrPtr, take);
        discarded += take;
      } else {
        this._feedSilence(128);
      }
      guard++;
    }

    // Drain any remaining available samples into the ring cushion
    this._drainToRing();
    while (this.ringAvail < 512 && guard < 400) {
      this._feedSilence(128);
      this._drainToRing();
      guard++;
    }
  }

  _feedSilence(totalFrames) {
    let remaining = totalFrames;
    while (remaining > 0) {
      const n = Math.min(remaining, MAX_BLOCK);
      const f32 = this.wasm.heap.HEAPF32;
      f32.fill(0, this.inPtrL >> 2, (this.inPtrL >> 2) + n);
      f32.fill(0, this.inPtrR >> 2, (this.inPtrR >> 2) + n);
      this.ex.rb_process(this.state, this.inArrPtr, n, 0);
      remaining -= n;
    }
  }

  _drainToRing() {
    let avail = this.ex.rb_available(this.state);
    while (avail > 0) {
      const n = Math.min(avail, MAX_BLOCK);
      const got = this.ex.rb_retrieve(this.state, this.outArrPtr, n);
      if (got <= 0) break;
      const f32 = this.wasm.heap.HEAPF32;
      const offL = this.outPtrL >> 2;
      const offR = this.outPtrR >> 2;
      let w = this.ringWrite;
      const ringL = this.ringL;
      const ringR = this.ringR;
      for (let i = 0; i < got; i++) {
        ringL[w] = f32[offL + i];
        ringR[w] = f32[offR + i];
        w = (w + 1) & RING_MASK;
      }
      this.ringWrite = w;
      avail = this.ex.rb_available(this.state);
    }
  }

  setParams({ workletPitchScale, rbFormantPreserved, rbFormantScale }) {
    if (Math.abs(workletPitchScale - this.currentPitchScale) > 1e-7) {
      this.currentPitchScale = workletPitchScale;
      this.ex.rb_set_pitch_scale(this.state, workletPitchScale);
    }
    if (rbFormantPreserved !== this.currentFormantPreserved) {
      this.currentFormantPreserved = rbFormantPreserved;
      this.ex.rb_set_formant_option(
        this.state,
        rbFormantPreserved ? RB_OPT.FormantPreserved : RB_OPT.FormantShifted
      );
    }
    if (Math.abs(rbFormantScale - this.currentFormantScale) > 1e-7) {
      this.currentFormantScale = rbFormantScale;
      this.ex.rb_set_formant_scale(this.state, rbFormantScale);
    }
  }

  process(inL, inR, outL, outR, count) {
    // Copy input into WASM heap
    const f32 = this.wasm.heap.HEAPF32;
    f32.set(inL.subarray(0, count), this.inPtrL >> 2);
    f32.set(inR.subarray(0, count), this.inPtrR >> 2);

    this.ex.rb_process(this.state, this.inArrPtr, count, 0);
    this._drainToRing();

    const avail = this.ringAvail;
    if (avail >= count) {
      let r = this.ringRead;
      const ringL = this.ringL;
      const ringR = this.ringR;
      for (let i = 0; i < count; i++) {
        outL[i] = ringL[r];
        outR[i] = ringR[r];
        r = (r + 1) & RING_MASK;
      }
      this.ringRead = r;
    } else {
      // Underrun guard: output what we have, hold-fade remainder to zero
      this.underruns++;
      let r = this.ringRead;
      const ringL = this.ringL;
      const ringR = this.ringR;
      for (let i = 0; i < avail; i++) {
        outL[i] = ringL[r];
        outR[i] = ringR[r];
        r = (r + 1) & RING_MASK;
      }
      this.ringRead = r;
      for (let i = avail; i < count; i++) {
        outL[i] = 0;
        outR[i] = 0;
      }
    }
  }

  destroy() {
    if (this.state) {
      this.ex.rb_delete(this.state);
      this.state = 0;
    }
    for (const ptr of [this.inPtrL, this.inPtrR, this.outPtrL, this.outPtrR, this.inArrPtr, this.outArrPtr]) {
      if (ptr) this.ex.wasm_free(ptr);
    }
  }
}
