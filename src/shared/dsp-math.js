// Pure DSP math for the one-pass YouTube speed + key-shift pipeline.
//
// Pipeline:
//   1. <video>.preservesPitch = false, <video>.playbackRate = speed
//      → Chrome performs a plain rate resample (zero WSOLA artifacts):
//        time scaled by 1/speed, pitch & formants scaled by `speed`.
//   2. Single spectral AudioWorklet stage (1:1 sample count, timeRatio = 1.0):
//      → Applies pitch ratio = targetPitchRatio / speed
//        so final pitch = speed * (targetPitchRatio / speed) = targetPitchRatio.
//      → When formant preservation is ON, restores formants back to the
//        original recording's timbre (1.0x relative to original, NOT input):
//          - Rubber Band R3: FormantPreserved + formantScale = 1 / speed
//          - Signalsmith:    formantCompensation = true, formantSemitones = -12 * log2(speed)
//      → When formant preservation is OFF, formants shift naturally with the
//        user's key shift (targetPitchRatio):
//          - Rubber Band R3: FormantShifted (pitchScale shifts formants by r/s → s*(r/s) = r)
//          - Signalsmith:    formantCompensation = false, formantSemitones = 0

export const SPEED_MIN = 0.25;
export const SPEED_MAX = 2.0;
export const SEMITONES_MIN = -12;
export const SEMITONES_MAX = 12;
export const CENTS_MIN = -50;
export const CENTS_MAX = 50;

export const SPEED_EPS = 1e-4;
export const PITCH_EPS = 1e-4;

export const ENGINES = Object.freeze({
  R3: 'rubberband-r3',
  SIGNALSMITH: 'signalsmith',
});

export const DEFAULT_STATE = Object.freeze({
  enabled: true,
  speed: 1.0,
  semitones: 0,
  cents: 0,
  formantPreserve: true,
  engine: ENGINES.R3,
});

export function clamp(value, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return min;
  return Math.max(min, Math.min(max, n));
}

export function normalizeState(raw = {}) {
  const speed = Math.round(clamp(raw.speed ?? DEFAULT_STATE.speed, SPEED_MIN, SPEED_MAX) * 100) / 100;
  const semitones = Math.round(clamp(raw.semitones ?? DEFAULT_STATE.semitones, SEMITONES_MIN, SEMITONES_MAX));
  const cents = Math.round(clamp(raw.cents ?? DEFAULT_STATE.cents, CENTS_MIN, CENTS_MAX));
  const enabled = raw.enabled !== undefined ? Boolean(raw.enabled) : DEFAULT_STATE.enabled;
  const formantPreserve = raw.formantPreserve !== undefined
    ? Boolean(raw.formantPreserve)
    : DEFAULT_STATE.formantPreserve;
  const engine = raw.engine === ENGINES.SIGNALSMITH ? ENGINES.SIGNALSMITH : ENGINES.R3;
  return { enabled, speed, semitones, cents, formantPreserve, engine };
}

export function totalSemitones(state) {
  return (state.semitones || 0) + (state.cents || 0) / 100;
}

/**
 * True when audio should pass through untouched (0 ms added latency,
 * <video>.preservesPitch = true, playbackRate = 1.0).
 */
export function isBypass(state) {
  if (!state || !state.enabled) return true;
  const speedOff = Math.abs((state.speed ?? 1.0) - 1.0) < SPEED_EPS;
  const pitchOff = Math.abs(totalSemitones(state)) < PITCH_EPS;
  return speedOff && pitchOff;
}

/**
 * Compute exact parameters for the single spectral AudioWorklet stage.
 */
export function computeOnePassParams(state) {
  const s = normalizeState(state);
  const bypass = isBypass(s);
    if (bypass) {
    return {
      bypass: true,
      videoRate: 1.0,
      videoPreservesPitch: true,
      targetPitchRatio: 1.0,
      workletPitchScale: 1.0,
      workletSemitones: 0,
      rbFormantPreserved: false,
      rbFormantScale: 1.0,
      ssFormantCompensation: false,
      ssFormantSemitones: 0,
      ssFormantBaseHz: 0,
      engine: s.engine,
    };
  }

  const semi = totalSemitones(s);
  const targetPitchRatio = Math.pow(2, semi / 12);
  const speedSemitones = 12 * Math.log2(s.speed);

  // Pitch shift required in the worklet after Chrome resamples by `s.speed`.
  const workletPitchScale = targetPitchRatio / s.speed;
  const workletSemitones = semi - speedSemitones;

  // Formant calibration:
  // Input to worklet has formants scaled by `s.speed` (shifted by `speedSemitones`).
  // - If formantPreserve is ON, target original formants (1.0x):
  //   * Rubber Band R3 with FormantPreserved + non-zero `formantScale` multiplies
  //     the pitch-shifted formant envelope (which sits at `s * (r/s) = r`) by `formantScale`.
  //     Passing `formantScale = 1 / r` restores `r * (1/r) = 1.0x` (verified in bench/dsp-bench.mjs).
  //   * Signalsmith with `formantCompensation = true` cancels `workletSemitones` (leaving
  //     formants at `speedSemitones`), so `formantSemitones = -speedSemitones` restores `0 st`.
  // - If formantPreserve is OFF, let formants shift naturally with the user's key change (`targetPitchRatio`):
  //   * Rubber Band R3 with FormantShifted scales formants by `workletPitchScale = r/s` → `s*(r/s) = r`.
  //   * Signalsmith with `formantCompensation = false, formantSemitones = 0` scales formants by `r/s` → `r`.
  //
  // Note: when user only changed speed (semi === 0), `FormantShifted` already yields
  // `s * (1/s) = 1.0` naturally with zero cepstral formant-envelope estimation error!
  // So we only engage cepstral formant preservation when the user actually shifted pitch
  // (|semi| >= PITCH_EPS). That avoids unnecessary vocal timbre coloration during pure slowdowns.
  const pitchChanged = Math.abs(semi) >= PITCH_EPS;
  const preserveFormants = s.formantPreserve && pitchChanged;

  return {
    bypass: false,
    videoRate: s.speed,
    videoPreservesPitch: false,
    targetPitchRatio,
    workletPitchScale,
    workletSemitones,
    rbFormantPreserved: preserveFormants,
    rbFormantScale: preserveFormants ? 1.0 / targetPitchRatio : 0.0,
    ssFormantCompensation: preserveFormants,
    ssFormantSemitones: preserveFormants ? -speedSemitones : 0,
    // Fixed formant base (200 Hz in original-speed coordinates -> 200 * speed in
    // resampled input) avoids Signalsmith's monophonic auto-pitch-tracker (base=0)
    // jumping wildly on polyphonic music and causing 3-4 dB formant pumping/warble.
    ssFormantBaseHz: preserveFormants ? Math.max(80, Math.round(200 * s.speed)) : 0,
    engine: s.engine,
  };
}
