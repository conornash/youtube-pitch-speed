// Transparent stereo lookahead peak limiter.
//
// Phase-vocoder resynthesis alters inter-harmonic phase relationships, which can
// push a -0.5 dBFS mastered YouTube track briefly to +1.5..+3 dBFS. Without a
// limiter, Chrome/CoreAudio hard-clips those peaks into audible crackle.
//
// Properties:
//   - Unity gain (1.0, bit-exact) whenever stereo peak <= ceiling (-0.3 dBFS)
//   - 5 ms lookahead with monotonic-deque sliding-window peak detector (O(1) amortized)
//   - Stereo-linked gain reduction so the stereo image never tilts
//   - Smooth exponential attack/release over the lookahead window
//   - Zero per-block allocations

export class LookaheadLimiter {
  constructor(sampleRate, ceilingDb = -0.3, lookaheadMs = 5.0, releaseMs = 60.0) {
    this.sampleRate = sampleRate;
    this.ceiling = Math.pow(10, ceilingDb / 20); // ~0.96605 at -0.3 dBFS
    this.delaySamples = Math.max(1, Math.round((lookaheadMs * sampleRate) / 1000));
    this.bufLen = this.delaySamples + 1;

    this.delayL = new Float32Array(this.bufLen);
    this.delayR = new Float32Array(this.bufLen);
    this.writeIdx = 0;

    // Monotonic decreasing deque storing peak magnitudes + sample timestamps
    this.peakCap = this.bufLen + 4;
    this.dequeVal = new Float32Array(this.peakCap);
    this.dequePos = new Float64Array(this.peakCap);
    this.dequeHead = 0;
    this.dequeTail = 0;
    this.sampleCounter = 0;

    // Attack reaches target gain smoothly across the lookahead window;
    // release recovers gently without pumping.
    this.attackCoeff = Math.exp(-3.0 / this.delaySamples);
    this.releaseCoeff = Math.exp(-1.0 / Math.max(1, (releaseMs * sampleRate) / 1000));
    this.gain = 1.0;
    this.peakReductionDb = 0.0;
  }

  get latencySamples() {
    return this.delaySamples;
  }

  reset() {
    this.delayL.fill(0);
    this.delayR.fill(0);
    this.writeIdx = 0;
    this.dequeHead = 0;
    this.dequeTail = 0;
    this.sampleCounter = 0;
    this.gain = 1.0;
    this.peakReductionDb = 0.0;
  }

  processInPlace(outL, outR, count) {
    const delayL = this.delayL;
    const delayR = this.delayR;
    const bufLen = this.bufLen;
    const ceiling = this.ceiling;
    const attackCoeff = this.attackCoeff;
    const releaseCoeff = this.releaseCoeff;
    const peakCap = this.peakCap;
    const dVal = this.dequeVal;
    const dPos = this.dequePos;

    let writeIdx = this.writeIdx;
    let head = this.dequeHead;
    let tail = this.dequeTail;
    let counter = this.sampleCounter;
    let gain = this.gain;
    let minGain = 1.0;

    for (let i = 0; i < count; i++) {
      const inL = outL[i];
      const inR = outR[i];

      // Read delayed sample before overwriting
      let readIdx = writeIdx - this.delaySamples;
      if (readIdx < 0) readIdx += bufLen;
      const dL = delayL[readIdx];
      const dR = delayR[readIdx];

      delayL[writeIdx] = inL;
      delayR[writeIdx] = inR;
      writeIdx++;
      if (writeIdx === bufLen) writeIdx = 0;

      // Linked stereo absolute peak of incoming sample
      const absL = inL < 0 ? -inL : inL;
      const absR = inR < 0 ? -inR : inR;
      const peak = absL > absR ? absL : absR;

      // Evict expired entries outside the lookahead window
      const expireBefore = counter - this.delaySamples;
      while (head !== tail && dPos[head] < expireBefore) {
        head++;
        if (head === peakCap) head = 0;
      }

      // Maintain monotonic decreasing order from head to tail
      while (head !== tail) {
        let prev = tail - 1;
        if (prev < 0) prev += peakCap;
        if (dVal[prev] <= peak) {
          tail = prev;
        } else {
          break;
        }
      }
      dVal[tail] = peak;
      dPos[tail] = counter;
      tail++;
      if (tail === peakCap) tail = 0;
      counter++;

      const windowPeak = dVal[head];
      const targetGain = windowPeak > ceiling ? ceiling / windowPeak : 1.0;

      if (targetGain < gain) {
        gain = targetGain + attackCoeff * (gain - targetGain);
      } else {
        gain = targetGain + releaseCoeff * (gain - targetGain);
      }

      // Hard safety clamp on the delayed sample itself so true output never exceeds ceiling
      const delayedPeak = (dL < 0 ? -dL : dL) > (dR < 0 ? -dR : dR)
        ? (dL < 0 ? -dL : dL)
        : (dR < 0 ? -dR : dR);
      let appliedGain = gain;
      if (delayedPeak * appliedGain > ceiling) {
        appliedGain = ceiling / delayedPeak;
        gain = appliedGain;
      }

      if (appliedGain < minGain) minGain = appliedGain;

      outL[i] = dL * appliedGain;
      outR[i] = dR * appliedGain;
    }

    this.writeIdx = writeIdx;
    this.dequeHead = head;
    this.dequeTail = tail;
    this.sampleCounter = counter;
    this.gain = gain;
    this.peakReductionDb = minGain < 1.0 ? 20 * Math.log10(minGain) : 0.0;
  }
}
