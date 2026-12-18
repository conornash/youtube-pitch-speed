// Pure LRU preset management (max 3 presets) and next-song state resolution.

import { DEFAULT_STATE, normalizeState } from './dsp-math.js';

export const MAX_PRESETS = 3;

export function normalizePresetInput(raw = {}) {
  const s = normalizeState(raw);
  return {
    speed: s.speed,
    semitones: s.semitones,
    cents: s.cents,
    formantPreserve: s.formantPreserve,
  };
}

export function presetSignature(p) {
  const n = normalizePresetInput(p);
  return `${n.speed.toFixed(2)}|${n.semitones}|${n.cents}|${n.formantPreserve ? 1 : 0}`;
}

export function isDefaultPreset(p) {
  const n = normalizePresetInput(p);
  return n.speed === 1.0 && n.semitones === 0 && n.cents === 0;
}

export function formatPresetLabel(p) {
  const n = normalizePresetInput(p);
  const speedStr = `${n.speed.toFixed(2).replace(/0$/, '')}×`;
  const stSign = n.semitones > 0 ? '+' : '';
  const stStr = `${stSign}${n.semitones}st`;
  if (n.cents !== 0) {
    const cSign = n.cents > 0 ? '+' : '';
    return `${speedStr} · ${stStr} ${cSign}${n.cents}¢`;
  }
  return `${speedStr} · ${stStr}`;
}

/**
 * Save a preset into an MRU-ordered list (index 0 = most recently used).
 * - If an identical preset already exists, promotes it to MRU without duplicating.
 * - Otherwise inserts at MRU and evicts the least-recently-used entry past MAX_PRESETS.
 */
export function savePresetLru(presets, candidate, now = Date.now()) {
  const clean = normalizePresetInput(candidate);
  const sig = presetSignature(clean);
  const list = Array.isArray(presets) ? presets.slice() : [];

  const existingIdx = list.findIndex((item) => presetSignature(item) === sig);
  if (existingIdx !== -1) {
    const existing = list[existingIdx];
    list.splice(existingIdx, 1);
    list.unshift({
      ...clean,
      id: existing.id || sig,
      lastUsedAt: now,
    });
    return list.slice(0, MAX_PRESETS);
  }

  list.unshift({
    ...clean,
    id: sig,
    lastUsedAt: now,
  });

  // Evict least recently used (tail of MRU-ordered array)
  return list.slice(0, MAX_PRESETS);
}

/**
 * Mark an existing preset as most-recently-used (called when the user applies it).
 */
export function touchPresetLru(presets, id, now = Date.now()) {
  const list = Array.isArray(presets) ? presets.slice() : [];
  const idx = list.findIndex((item) => item.id === id);
  if (idx === -1) return list.slice(0, MAX_PRESETS);

  const [picked] = list.splice(idx, 1);
  list.unshift({
    ...normalizePresetInput(picked),
    id: picked.id,
    lastUsedAt: now,
  });
  return list.slice(0, MAX_PRESETS);
}

/**
 * Remove a preset by id.
 */
export function removePresetLru(presets, id) {
  const list = Array.isArray(presets) ? presets.slice() : [];
  return list.filter((item) => item.id !== id).slice(0, MAX_PRESETS);
}

/**
 * Decide the audio state when navigating to the next song on YouTube.
 * - When `prefs.persistAcrossSongs` is true, carry forward `prevState` (updated with
 *   latest global engine preference) instead of resetting.
 * - When `prefs.persistAcrossSongs` is false, load `savedVideoState` if present, or
 *   reset to default speed/key while keeping global `engine` & `formantPreserve`.
 */
export function resolveNextVideoState({ prevState, savedVideoState, prefs }) {
  const globalEngine = prefs?.engine ?? DEFAULT_STATE.engine;
  const globalFormant = prefs?.formantPreserve ?? DEFAULT_STATE.formantPreserve;

  if (prefs?.persistAcrossSongs && prevState) {
    return normalizeState({
      ...DEFAULT_STATE,
      ...prevState,
      engine: globalEngine,
    });
  }

  if (savedVideoState) {
    return normalizeState({
      ...DEFAULT_STATE,
      ...savedVideoState,
      engine: globalEngine,
      formantPreserve:
        savedVideoState.formantPreserve !== undefined
          ? savedVideoState.formantPreserve
          : globalFormant,
    });
  }

  return normalizeState({
    ...DEFAULT_STATE,
    engine: globalEngine,
    formantPreserve: globalFormant,
  });
}
