import { DEFAULT_STATE, ENGINES, normalizeState } from '../shared/dsp-math.js';
import {
  formatPresetLabel,
  isDefaultPreset,
  presetSignature,
} from '../shared/presets.js';
import {
  deletePreset,
  loadGlobalPrefs,
  loadPresets,
  savePreset,
  touchPreset,
} from '../shared/storage.js';

const el = {
  statusDot: document.getElementById('status-dot'),
  btnReset: document.getElementById('btn-reset'),
  btnPower: document.getElementById('btn-power'),
  inactiveBanner: document.getElementById('inactive-banner'),
  errorBanner: document.getElementById('error-banner'),
  controls: document.getElementById('controls'),
  speedValue: document.getElementById('speed-value'),
  speedSlider: document.getElementById('speed-slider'),
  speedDown: document.getElementById('speed-down'),
  speedUp: document.getElementById('speed-up'),
  speedPills: Array.from(document.querySelectorAll('#speed-pills .pill')),
  pitchValue: document.getElementById('pitch-value'),
  pitchSlider: document.getElementById('pitch-slider'),
  pitchDown: document.getElementById('pitch-down'),
  pitchUp: document.getElementById('pitch-up'),
  centsSlider: document.getElementById('cents-slider'),
  centsValue: document.getElementById('cents-value'),
  btnSavePreset: document.getElementById('btn-save-preset'),
  presetsList: document.getElementById('presets-list'),
  engR3: document.getElementById('eng-r3'),
  engSs: document.getElementById('eng-ss'),
  chkFormant: document.getElementById('chk-formant'),
  chkPersist: document.getElementById('chk-persist'),
  telemetry: document.getElementById('telemetry'),
};

let activeTabId = null;
let presets = [];
let snapshot = {
  hasVideo: false,
  adActive: false,
  bypass: true,
  workletReady: false,
  attachError: null,
  persistAcrossSongs: false,
  state: normalizeState(DEFAULT_STATE),
  engineStatus: {},
};

let pendingPatch = null;
let inflight = false;

async function sendPatch(patch) {
  if (!activeTabId) return;
  const { persistAcrossSongs, ...audioPatch } = patch;
  if (persistAcrossSongs !== undefined) {
    snapshot.persistAcrossSongs = Boolean(persistAcrossSongs);
  }
  snapshot.state = normalizeState({ ...snapshot.state, ...audioPatch });
  render();

  pendingPatch = { ...(pendingPatch || {}), ...patch };
  if (inflight) return;

  inflight = true;
  try {
    while (pendingPatch) {
      const next = pendingPatch;
      pendingPatch = null;
      const resp = await chrome.tabs.sendMessage(activeTabId, {
        type: 'set-state',
        patch: next,
      });
      if (resp) {
        snapshot = resp;
        render();
      }
    }
  } catch {
    snapshot.attachError = 'Reload the YouTube tab to reconnect the extension.';
    render();
  } finally {
    inflight = false;
  }
}

function renderPresets() {
  const s = snapshot.state;
  const currentSig = presetSignature(s);
  const atDefault = isDefaultPreset(s);

  el.btnSavePreset.disabled = atDefault;
  el.btnSavePreset.title = atDefault
    ? 'Adjust speed or key to save a preset'
    : 'Save current speed & key (keeps last 3, LRU eviction)';

  el.presetsList.replaceChildren();

  if (presets.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'presets-empty';
    empty.textContent = 'No saved presets yet';
    el.presetsList.appendChild(empty);
    return;
  }

  for (const preset of presets) {
    const row = document.createElement('div');
    row.className = 'preset-item';

    const applyBtn = document.createElement('button');
    applyBtn.className = 'preset-apply';
    const isMatch = !snapshot.bypass && presetSignature(preset) === currentSig;
    if (isMatch) applyBtn.classList.add('active');
    applyBtn.title = `Apply ${formatPresetLabel(preset)} (Formant ${preset.formantPreserve ? 'On' : 'Off'})`;

    const labelSpan = document.createElement('span');
    labelSpan.textContent = formatPresetLabel(preset);
    const metaSpan = document.createElement('span');
    metaSpan.className = 'preset-meta';
    metaSpan.textContent = preset.formantPreserve ? 'Formant' : 'Raw';

    applyBtn.append(labelSpan, metaSpan);
    applyBtn.addEventListener('click', async () => {
      presets = await touchPreset(preset.id);
      await sendPatch({
        enabled: true,
        speed: preset.speed,
        semitones: preset.semitones,
        cents: preset.cents,
        formantPreserve: preset.formantPreserve,
      });
    });

    const delBtn = document.createElement('button');
    delBtn.className = 'preset-del';
    delBtn.textContent = '×';
    delBtn.title = 'Remove preset';
    delBtn.addEventListener('click', async () => {
      presets = await deletePreset(preset.id);
      renderPresets();
    });

    row.append(applyBtn, delBtn);
    el.presetsList.appendChild(row);
  }
}

function render() {
  const s = snapshot.state;

  // Power button
  el.btnPower.classList.toggle('active', s.enabled);
  el.btnPower.textContent = s.enabled ? 'On' : 'Bypass';

  // Status dot
  el.statusDot.classList.remove('active', 'error');
  if (snapshot.attachError) {
    el.statusDot.classList.add('error');
  } else if (!snapshot.bypass && snapshot.workletReady) {
    el.statusDot.classList.add('active');
  }

  // Error banner
  if (snapshot.attachError) {
    el.errorBanner.textContent = snapshot.attachError;
    el.errorBanner.classList.remove('hidden');
  } else {
    el.errorBanner.classList.add('hidden');
  }

  // Speed
  el.speedSlider.value = s.speed.toFixed(2);
  el.speedValue.textContent = `${s.speed.toFixed(2)}×`;
  el.speedValue.classList.toggle('modified', Math.abs(s.speed - 1.0) >= 0.005);
  for (const pill of el.speedPills) {
    const val = Number(pill.dataset.speed);
    pill.classList.toggle('active', Math.abs(s.speed - val) < 0.005);
  }

  // Semitones
  el.pitchSlider.value = String(s.semitones);
  const sign = s.semitones > 0 ? '+' : '';
  el.pitchValue.textContent = `${sign}${s.semitones} st`;
  el.pitchValue.classList.toggle('modified', s.semitones !== 0);

  // Cents
  el.centsSlider.value = String(s.cents);
  const cSign = s.cents > 0 ? '+' : '';
  el.centsValue.textContent = `${cSign}${s.cents}¢`;
  el.centsValue.classList.toggle('modified', s.cents !== 0);

  // Presets
  renderPresets();

  // Engine, Formant & Keep Across Songs
  el.engR3.classList.toggle('active', s.engine === ENGINES.R3);
  el.engSs.classList.toggle('active', s.engine === ENGINES.SIGNALSMITH);
  el.chkFormant.checked = Boolean(s.formantPreserve);
  el.chkPersist.checked = Boolean(snapshot.persistAcrossSongs);

  // Telemetry line
  if (!activeTabId) {
    el.telemetry.textContent = 'Not on YouTube';
  } else if (snapshot.adActive) {
    el.telemetry.textContent = 'Ad playing · temporary bypass';
  } else if (snapshot.bypass) {
    el.telemetry.textContent = 'Bypass · 0 ms (untouched audio)';
  } else if (!snapshot.workletReady) {
    el.telemetry.textContent = 'Initializing WASM engine…';
  } else {
    const st = snapshot.engineStatus || {};
    const engLabel = st.activeEngine === ENGINES.SIGNALSMITH ? 'Signalsmith' : 'Rubber Band R3';
    const srKhz = ((st.sampleRate || 48000) / 1000).toFixed(st.sampleRate % 1000 ? 1 : 0);
    const lat = st.latencyMs ?? 0;
    const und = st.underruns ? ` · ${st.underruns} underruns` : '';
    el.telemetry.textContent = `${engLabel} · ${srKhz} kHz · ${lat} ms${und}`;
  }
}

function bindEvents() {
  el.btnPower.addEventListener('click', () => {
    sendPatch({ enabled: !snapshot.state.enabled });
  });

  el.btnReset.addEventListener('click', () => {
    sendPatch({ enabled: true, speed: 1.0, semitones: 0, cents: 0 });
  });

  el.speedSlider.addEventListener('input', () => {
    sendPatch({ speed: Number(el.speedSlider.value), enabled: true });
  });
  el.speedDown.addEventListener('click', () => {
    sendPatch({ speed: Math.round((snapshot.state.speed - 0.05) * 100) / 100, enabled: true });
  });
  el.speedUp.addEventListener('click', () => {
    sendPatch({ speed: Math.round((snapshot.state.speed + 0.05) * 100) / 100, enabled: true });
  });
  el.speedValue.addEventListener('click', () => {
    sendPatch({ speed: 1.0 });
  });
  for (const pill of el.speedPills) {
    pill.addEventListener('click', () => {
      sendPatch({ speed: Number(pill.dataset.speed), enabled: true });
    });
  }

  el.pitchSlider.addEventListener('input', () => {
    sendPatch({ semitones: Number(el.pitchSlider.value), enabled: true });
  });
  el.pitchDown.addEventListener('click', () => {
    sendPatch({ semitones: snapshot.state.semitones - 1, enabled: true });
  });
  el.pitchUp.addEventListener('click', () => {
    sendPatch({ semitones: snapshot.state.semitones + 1, enabled: true });
  });
  el.pitchValue.addEventListener('click', () => {
    sendPatch({ semitones: 0 });
  });

  el.centsSlider.addEventListener('input', () => {
    sendPatch({ cents: Number(el.centsSlider.value), enabled: true });
  });
  el.centsValue.addEventListener('click', () => {
    sendPatch({ cents: 0 });
  });

  el.btnSavePreset.addEventListener('click', async () => {
    if (isDefaultPreset(snapshot.state)) return;
    presets = await savePreset(snapshot.state);
    renderPresets();
  });

  el.engR3.addEventListener('click', () => {
    sendPatch({ engine: ENGINES.R3 });
  });
  el.engSs.addEventListener('click', () => {
    sendPatch({ engine: ENGINES.SIGNALSMITH });
  });
  el.chkFormant.addEventListener('change', () => {
    sendPatch({ formantPreserve: el.chkFormant.checked });
  });
  el.chkPersist.addEventListener('change', () => {
    sendPatch({ persistAcrossSongs: el.chkPersist.checked });
  });

  // Keyboard shortcuts while popup is focused
  window.addEventListener('keydown', (e) => {
    if (e.target && e.target.tagName === 'INPUT') return;
    if (e.key === '0') {
      sendPatch({ enabled: true, speed: 1.0, semitones: 0, cents: 0 });
    } else if (e.key === 'ArrowUp' || e.key === '+' || e.key === '=') {
      e.preventDefault();
      sendPatch({ semitones: snapshot.state.semitones + 1, enabled: true });
    } else if (e.key === 'ArrowDown' || e.key === '-') {
      e.preventDefault();
      sendPatch({ semitones: snapshot.state.semitones - 1, enabled: true });
    } else if (e.key === '[') {
      sendPatch({ speed: Math.round((snapshot.state.speed - 0.05) * 100) / 100, enabled: true });
    } else if (e.key === ']') {
      sendPatch({ speed: Math.round((snapshot.state.speed + 0.05) * 100) / 100, enabled: true });
    }
  });
}

async function init() {
  bindEvents();
  const [loadedPresets, prefs, tabs] = await Promise.all([
    loadPresets(),
    loadGlobalPrefs(),
    chrome.tabs.query({ active: true, currentWindow: true }),
  ]);
  presets = loadedPresets;
  snapshot.persistAcrossSongs = prefs.persistAcrossSongs;

  const tab = tabs[0];
  const isYt = Boolean(tab?.id && tab.url && tab.url.startsWith('https://www.youtube.com/'));

  if (!isYt) {
    el.inactiveBanner.classList.remove('hidden');
    el.controls.classList.add('disabled');
    render();
    return;
  }

  activeTabId = tab.id;
  try {
    const resp = await chrome.tabs.sendMessage(activeTabId, { type: 'get-state' });
    if (resp) {
      snapshot = resp;
    }
  } catch {
    snapshot.attachError = 'Refresh this YouTube tab once after installing the extension.';
  }
  render();
}

init();
