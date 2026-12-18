// Chrome storage helpers for global preferences (engine, formantPreserve,
// persistAcrossSongs, stickyState), per-YouTube-video settings, and the
// last 3 saved presets (LRU eviction).

import { DEFAULT_STATE, normalizeState } from './dsp-math.js';
import {
  MAX_PRESETS,
  normalizePresetInput,
  removePresetLru,
  resolveNextVideoState,
  savePresetLru,
  touchPresetLru,
} from './presets.js';

const PREFS_KEY = 'prefs';
const VIDEOS_KEY = 'videos';
const PRESETS_KEY = 'presets';
const MAX_SAVED_VIDEOS = 200;

export async function loadGlobalPrefs() {
  const res = await chrome.storage.local.get(PREFS_KEY);
  const raw = res?.[PREFS_KEY] || {};
  const norm = normalizeState({
    ...DEFAULT_STATE,
    engine: raw.engine,
    formantPreserve: raw.formantPreserve,
  });
  const persistAcrossSongs = Boolean(raw.persistAcrossSongs);
  const stickyState = raw.stickyState
    ? normalizeState({
        ...DEFAULT_STATE,
        ...raw.stickyState,
        engine: norm.engine,
      })
    : null;

  return {
    engine: norm.engine,
    formantPreserve: norm.formantPreserve,
    persistAcrossSongs,
    stickyState,
  };
}

export async function saveGlobalPrefs(patch = {}) {
  const current = await loadGlobalPrefs();
  const nextEngine = patch.engine !== undefined ? patch.engine : current.engine;
  const nextFormant =
    patch.formantPreserve !== undefined ? patch.formantPreserve : current.formantPreserve;
  const nextPersist =
    patch.persistAcrossSongs !== undefined
      ? Boolean(patch.persistAcrossSongs)
      : current.persistAcrossSongs;
  const nextSticky =
    patch.stickyState !== undefined
      ? patch.stickyState
        ? normalizeState({ ...DEFAULT_STATE, ...patch.stickyState, engine: nextEngine })
        : null
      : current.stickyState;

  const norm = normalizeState({
    ...DEFAULT_STATE,
    engine: nextEngine,
    formantPreserve: nextFormant,
  });

  const payload = {
    engine: norm.engine,
    formantPreserve: norm.formantPreserve,
    persistAcrossSongs: nextPersist,
    stickyState: nextSticky
      ? {
          enabled: nextSticky.enabled,
          speed: nextSticky.speed,
          semitones: nextSticky.semitones,
          cents: nextSticky.cents,
          formantPreserve: nextSticky.formantPreserve,
        }
      : null,
  };

  await chrome.storage.local.set({ [PREFS_KEY]: payload });
  return payload;
}

export async function loadSavedVideoEntry(videoId) {
  if (!videoId) return null;
  const res = await chrome.storage.local.get(VIDEOS_KEY);
  const videos = res?.[VIDEOS_KEY] || {};
  return videos[videoId] || null;
}

export async function loadInitialVideoState(videoId) {
  const prefs = await loadGlobalPrefs();
  if (prefs.persistAcrossSongs && prefs.stickyState) {
    return normalizeState({
      ...DEFAULT_STATE,
      ...prefs.stickyState,
      engine: prefs.engine,
    });
  }
  const saved = await loadSavedVideoEntry(videoId);
  return resolveNextVideoState({
    prevState: null,
    savedVideoState: saved,
    prefs,
  });
}

export async function saveVideoState(videoId, state, { persistAcrossSongs } = {}) {
  const norm = normalizeState(state);
  const prefsPatch = {
    engine: norm.engine,
    formantPreserve: norm.formantPreserve,
  };
  if (persistAcrossSongs !== undefined) {
    prefsPatch.persistAcrossSongs = Boolean(persistAcrossSongs);
  }
  const existingPrefs = await loadGlobalPrefs();
  const effectivePersist =
    persistAcrossSongs !== undefined
      ? Boolean(persistAcrossSongs)
      : existingPrefs.persistAcrossSongs;

  if (effectivePersist) {
    prefsPatch.stickyState = {
      enabled: norm.enabled,
      speed: norm.speed,
      semitones: norm.semitones,
      cents: norm.cents,
      formantPreserve: norm.formantPreserve,
    };
  }
  await saveGlobalPrefs(prefsPatch);

  if (!videoId) return;

  const res = await chrome.storage.local.get(VIDEOS_KEY);
  const videos = { ...(res?.[VIDEOS_KEY] || {}) };

  const isDefault =
    norm.enabled &&
    norm.speed === 1.0 &&
    norm.semitones === 0 &&
    norm.cents === 0;

  if (isDefault) {
    delete videos[videoId];
  } else {
    videos[videoId] = {
      enabled: norm.enabled,
      speed: norm.speed,
      semitones: norm.semitones,
      cents: norm.cents,
      formantPreserve: norm.formantPreserve,
      updatedAt: Date.now(),
    };
    const keys = Object.keys(videos);
    if (keys.length > MAX_SAVED_VIDEOS) {
      keys
        .sort((a, b) => (videos[a]?.updatedAt || 0) - (videos[b]?.updatedAt || 0))
        .slice(0, keys.length - MAX_SAVED_VIDEOS)
        .forEach((k) => delete videos[k]);
    }
  }

  await chrome.storage.local.set({ [VIDEOS_KEY]: videos });
}

// --- LRU Presets (last 3 saved) ---

export async function loadPresets() {
  const res = await chrome.storage.local.get(PRESETS_KEY);
  const raw = res?.[PRESETS_KEY];
  if (!Array.isArray(raw)) return [];
  return raw.slice(0, MAX_PRESETS).map((p) => ({
    ...normalizePresetInput(p),
    id: String(p.id || ''),
    lastUsedAt: Number(p.lastUsedAt) || 0,
  }));
}

export async function savePreset(candidate) {
  const current = await loadPresets();
  const next = savePresetLru(current, candidate, Date.now());
  await chrome.storage.local.set({ [PRESETS_KEY]: next });
  return next;
}

export async function touchPreset(id) {
  const current = await loadPresets();
  const next = touchPresetLru(current, id, Date.now());
  await chrome.storage.local.set({ [PRESETS_KEY]: next });
  return next;
}

export async function deletePreset(id) {
  const current = await loadPresets();
  const next = removePresetLru(current, id);
  await chrome.storage.local.set({ [PRESETS_KEY]: next });
  return next;
}
