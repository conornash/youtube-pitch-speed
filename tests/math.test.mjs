import assert from 'node:assert/strict';
import test from 'node:test';
import {
  computeOnePassParams,
  DEFAULT_STATE,
  ENGINES,
  isBypass,
  normalizeState,
  totalSemitones,
} from '../src/shared/dsp-math.js';

test('default state is bypassed with 0 ms passthrough', () => {
  const s = normalizeState(DEFAULT_STATE);
  assert.equal(isBypass(s), true);
  const p = computeOnePassParams(s);
  assert.equal(p.bypass, true);
  assert.equal(p.videoRate, 1.0);
  assert.equal(p.videoPreservesPitch, true);
});

test('clamping enforces safe speed, semitone, and cents bounds', () => {
  const s = normalizeState({ speed: 99, semitones: -40, cents: 200 });
  assert.equal(s.speed, 2.0);
  assert.equal(s.semitones, -12);
  assert.equal(s.cents, 50);

  const low = normalizeState({ speed: 0.01, semitones: 40, cents: -200 });
  assert.equal(low.speed, 0.25);
  assert.equal(low.semitones, 12);
  assert.equal(low.cents, -50);
});

test('one-pass math: pure slowdown (0.5x, 0st) yields worklet pitchScale=2.0 and skips unnecessary cepstral formant warp', () => {
  const p = computeOnePassParams({
    enabled: true,
    speed: 0.5,
    semitones: 0,
    cents: 0,
    formantPreserve: true,
    engine: ENGINES.R3,
  });
  assert.equal(p.bypass, false);
  assert.equal(p.videoRate, 0.5);
  assert.equal(p.videoPreservesPitch, false);
  assert.ok(Math.abs(p.workletPitchScale - 2.0) < 1e-9);
  assert.ok(Math.abs(p.workletSemitones - 12.0) < 1e-9);
  // At 0 semitones, FormantShifted naturally restores s*(1/s)=1.0 without cepstral artifacts
  assert.equal(p.rbFormantPreserved, false);
  assert.equal(p.ssFormantCompensation, false);
});

test('one-pass math: combined 0.75x + 5st with formantPreserve=true computes exact R3 and Signalsmith formant calibration', () => {
  const p = computeOnePassParams({
    enabled: true,
    speed: 0.75,
    semitones: 5,
    cents: 0,
    formantPreserve: true,
    engine: ENGINES.R3,
  });
  const expectedR = Math.pow(2, 5 / 12);
  assert.equal(p.bypass, false);
  assert.equal(p.videoRate, 0.75);
  assert.equal(p.videoPreservesPitch, false);
  assert.ok(Math.abs(p.workletPitchScale - expectedR / 0.75) < 1e-9);
  // Product of Chrome resample * worklet pitchScale equals targetPitchRatio
  assert.ok(Math.abs(p.videoRate * p.workletPitchScale - expectedR) < 1e-9);
  // R3 formantScale = 1 / targetPitchRatio
  assert.equal(p.rbFormantPreserved, true);
  assert.ok(Math.abs(p.rbFormantScale - 1 / expectedR) < 1e-9);
  // Signalsmith formantSemitones = -12 * log2(speed) with formantCompensation=true
  // and speed-scaled fixed formantBaseHz (200 * speed) to avoid polyphonic auto-pitch warble
  assert.equal(p.ssFormantCompensation, true);
  assert.ok(Math.abs(p.ssFormantSemitones - -12 * Math.log2(0.75)) < 1e-9);
  assert.equal(p.ssFormantBaseHz, 150);
});

test('disabled state forces bypass regardless of speed/key values', () => {
  const p = computeOnePassParams({
    enabled: false,
    speed: 0.6,
    semitones: -4,
    cents: 15,
    formantPreserve: true,
  });
  assert.equal(p.bypass, true);
  assert.equal(p.videoRate, 1.0);
  assert.equal(p.videoPreservesPitch, true);
});

test('cents combine with semitones cleanly', () => {
  assert.ok(Math.abs(totalSemitones({ semitones: -2, cents: 25 }) - -1.75) < 1e-9);
});
