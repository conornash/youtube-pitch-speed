import assert from 'node:assert/strict';
import test from 'node:test';
import { ENGINES } from '../src/shared/dsp-math.js';
import {
  formatPresetLabel,
  isDefaultPreset,
  MAX_PRESETS,
  removePresetLru,
  resolveNextVideoState,
  savePresetLru,
  touchPresetLru,
} from '../src/shared/presets.js';

test('savePresetLru stores up to 3 presets in MRU order and evicts the least recently used', () => {
  let list = [];
  list = savePresetLru(list, { speed: 0.75, semitones: -2, cents: 0, formantPreserve: true }, 100);
  list = savePresetLru(list, { speed: 0.85, semitones: 3, cents: 0, formantPreserve: true }, 200);
  list = savePresetLru(list, { speed: 0.50, semitones: 0, cents: 0, formantPreserve: false }, 300);

  assert.equal(list.length, MAX_PRESETS);
  assert.deepEqual(
    list.map((p) => p.speed),
    [0.5, 0.85, 0.75]
  );

  // Saving a 4th distinct preset evicts the LRU entry (0.75x / -2st)
  list = savePresetLru(list, { speed: 1.0, semitones: -5, cents: 10, formantPreserve: true }, 400);
  assert.equal(list.length, MAX_PRESETS);
  assert.deepEqual(
    list.map((p) => [p.speed, p.semitones]),
    [
      [1.0, -5],
      [0.5, 0],
      [0.85, 3],
    ]
  );
});

test('touchPresetLru promotes used preset to MRU so the true LRU item is evicted next (not FIFO)', () => {
  let list = [];
  list = savePresetLru(list, { speed: 0.75, semitones: -2, cents: 0, formantPreserve: true }, 100); // A
  list = savePresetLru(list, { speed: 0.85, semitones: 3, cents: 0, formantPreserve: true }, 200);  // B
  list = savePresetLru(list, { speed: 0.50, semitones: 0, cents: 0, formantPreserve: true }, 300);  // C
  // Order is now [C, B, A] (A is LRU). Use A -> order becomes [A, C, B] (B is now LRU).
  const idA = list[2].id;
  list = touchPresetLru(list, idA, 350);
  assert.deepEqual(
    list.map((p) => p.speed),
    [0.75, 0.5, 0.85]
  );
  assert.equal(list[0].lastUsedAt, 350);

  // Save D -> must evict B (0.85x), keeping A and C
  list = savePresetLru(list, { speed: 1.25, semitones: 1, cents: 0, formantPreserve: true }, 400);
  assert.deepEqual(
    list.map((p) => p.speed),
    [1.25, 0.75, 0.5]
  );
});

test('saving an identical preset promotes it to MRU without duplicating or evicting others', () => {
  let list = [];
  list = savePresetLru(list, { speed: 0.75, semitones: -2, cents: 0, formantPreserve: true }, 100);
  list = savePresetLru(list, { speed: 0.85, semitones: 3, cents: 0, formantPreserve: true }, 200);
  list = savePresetLru(list, { speed: 0.50, semitones: 0, cents: 0, formantPreserve: true }, 300);

  list = savePresetLru(list, { speed: 0.75, semitones: -2, cents: 0, formantPreserve: true }, 400);
  assert.equal(list.length, 3);
  assert.deepEqual(
    list.map((p) => p.speed),
    [0.75, 0.5, 0.85]
  );
  assert.equal(list[0].lastUsedAt, 400);
});

test('removePresetLru deletes only the matching preset', () => {
  let list = [];
  list = savePresetLru(list, { speed: 0.75, semitones: -2, cents: 0, formantPreserve: true }, 100);
  list = savePresetLru(list, { speed: 0.85, semitones: 3, cents: 0, formantPreserve: true }, 200);
  const removed = removePresetLru(list, list[0].id);
  assert.equal(removed.length, 1);
  assert.equal(removed[0].speed, 0.75);
});

test('formatPresetLabel and isDefaultPreset handle standard and fine-cents values', () => {
  assert.equal(isDefaultPreset({ speed: 1.0, semitones: 0, cents: 0 }), true);
  assert.equal(isDefaultPreset({ speed: 1.0, semitones: 0, cents: -5 }), false);
  assert.equal(formatPresetLabel({ speed: 0.75, semitones: -2, cents: 0 }), '0.75× · -2st');
  assert.equal(formatPresetLabel({ speed: 1.0, semitones: 3, cents: 15 }), '1.0× · +3st +15¢');
});

test('resolveNextVideoState carries current setting forward when persistAcrossSongs is true', () => {
  const prevState = {
    enabled: true,
    speed: 0.75,
    semitones: -3,
    cents: 10,
    formantPreserve: false,
    engine: ENGINES.R3,
  };
  const next = resolveNextVideoState({
    prevState,
    savedVideoState: { speed: 1.25, semitones: 4, cents: 0 },
    prefs: {
      persistAcrossSongs: true,
      engine: ENGINES.SIGNALSMITH,
      formantPreserve: true,
    },
  });
  assert.equal(next.speed, 0.75);
  assert.equal(next.semitones, -3);
  assert.equal(next.cents, 10);
  assert.equal(next.formantPreserve, false);
  assert.equal(next.engine, ENGINES.SIGNALSMITH);
});

test('resolveNextVideoState resets to default on unseen song and loads saved video when persistAcrossSongs is false', () => {
  const prevState = {
    enabled: true,
    speed: 0.65,
    semitones: -4,
    cents: 0,
    formantPreserve: true,
    engine: ENGINES.R3,
  };
  const unseen = resolveNextVideoState({
    prevState,
    savedVideoState: null,
    prefs: { persistAcrossSongs: false, engine: ENGINES.R3, formantPreserve: true },
  });
  assert.equal(unseen.speed, 1.0);
  assert.equal(unseen.semitones, 0);
  assert.equal(unseen.cents, 0);

  const seen = resolveNextVideoState({
    prevState,
    savedVideoState: { enabled: true, speed: 0.9, semitones: 2, cents: -5, formantPreserve: false },
    prefs: { persistAcrossSongs: false, engine: ENGINES.SIGNALSMITH, formantPreserve: true },
  });
  assert.equal(seen.speed, 0.9);
  assert.equal(seen.semitones, 2);
  assert.equal(seen.cents, -5);
  assert.equal(seen.formantPreserve, false);
  assert.equal(seen.engine, ENGINES.SIGNALSMITH);
});
