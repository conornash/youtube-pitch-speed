// Content-script audio controller for YouTube.
//
// Zero-touch until first non-bypass setting:
//   - When user keeps speed=1.0 and pitch=0, we never attach an AudioContext.
//   - On first adjustment, attaches a direct MediaElementAudioSourceNode (pure
//     48 kHz float32 PCM straight from YouTube's MSE decoder, zero WebRTC/tabCapture
//     degradation) with a parallel dry/wet crossfade graph:
//       source -> dryGain --------------------> destination (0 ms bypass)
//              -> StretchWorkletNode -> wetGain -> destination (R3 / Signalsmith + Limiter)

import { computeOnePassParams, DEFAULT_STATE, normalizeState } from '../shared/dsp-math.js';
import { resolveNextVideoState } from '../shared/presets.js';
import {
  loadGlobalPrefs,
  loadInitialVideoState,
  loadSavedVideoEntry,
  saveVideoState,
} from '../shared/storage.js';
import { extractYouTubeVideoId, findMainYouTubeVideo, isYouTubeAdShowing } from './youtube.js';

const CROSSFADE_SEC = 0.02; // 20 ms click-free dry/wet crossfade

// One MediaElementAudioSourceNode per HTMLMediaElement for its lifetime.
const attachedElements = new WeakMap();

let cachedTtPolicy = null;

function toScriptUrl(url) {
  if (globalThis.trustedTypes && typeof globalThis.trustedTypes.createPolicy === 'function') {
    if (!cachedTtPolicy) {
      try {
        cachedTtPolicy = globalThis.trustedTypes.createPolicy('yt-pitch-speed-worklet', {
          createScriptURL: (u) => u,
        });
      } catch {
        cachedTtPolicy = false;
      }
    }
    if (cachedTtPolicy) {
      return cachedTtPolicy.createScriptURL(url);
    }
  }
  return url;
}

async function addWorkletModuleSafe(audioWorklet, url) {
  try {
    await audioWorklet.addModule(url);
  } catch (err) {
    const trusted = toScriptUrl(url);
    if (trusted !== url) {
      await audioWorklet.addModule(trusted);
      return;
    }
    throw err;
  }
}

export class YouTubeAudioController {
  constructor() {
    this.state = normalizeState(DEFAULT_STATE);
    this.persistAcrossSongs = false;
    this.videoId = extractYouTubeVideoId();
    this.video = null;

    this.ctx = null;
    this.source = null;
    this.dryGain = null;
    this.wetGain = null;
    this.worklet = null;
    this.workletReady = false;
    this.attachPromise = null;
    this.attachError = null;

    this.engineStatus = {
      readyEngines: {},
      activeEngine: null,
      sampleRate: 48000,
      latencyMs: 0,
      underruns: 0,
    };

    this._applyingRate = false;
    this._adObserver = null;
    this._adActive = false;
    this._videoListeners = [];

    this._bindPageLifecycle();
    this._initForCurrentPage();
  }

  _bindPageLifecycle() {
    // YouTube SPA navigation events
    const onNav = () => this._handleNavigation();
    window.addEventListener('yt-navigate-finish', onNav, true);
    window.addEventListener('yt-page-data-updated', onNav, true);
    window.addEventListener('popstate', onNav, true);

    // Observe ad state class changes on .html5-video-player
    this._adObserver = new MutationObserver(() => {
      const adNow = isYouTubeAdShowing();
      if (adNow !== this._adActive) {
        this._adActive = adNow;
        this._applyToAudioAndVideo();
      }
    });

    const attachAdObserver = () => {
      const player = document.querySelector('.html5-video-player');
      if (player) {
        this._adObserver.disconnect();
        this._adObserver.observe(player, { attributes: true, attributeFilter: ['class'] });
        this._adActive = isYouTubeAdShowing();
      }
    };
    attachAdObserver();
    window.addEventListener('yt-navigate-finish', attachAdObserver, true);

    // Keep persistAcrossSongs synced if changed in another tab
    if (chrome.storage?.onChanged) {
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area === 'local' && changes.prefs?.newValue) {
          this.persistAcrossSongs = Boolean(changes.prefs.newValue.persistAcrossSongs);
        }
      });
    }
  }

  async _initForCurrentPage() {
    this.videoId = extractYouTubeVideoId();
    this._bindVideo(findMainYouTubeVideo());
    const prefs = await loadGlobalPrefs();
    this.persistAcrossSongs = prefs.persistAcrossSongs;
    this.state = await loadInitialVideoState(this.videoId);
    const params = computeOnePassParams(this.state);
    if (!params.bypass && this.video) {
      await this._ensureAttached();
    }
    this._applyToAudioAndVideo();
    this._notifyBadge();
  }

  async _handleNavigation() {
    const nextId = extractYouTubeVideoId();
    const nextVideo = findMainYouTubeVideo();
    const videoChanged = Boolean(nextVideo && nextVideo !== this.video);
    if (videoChanged) {
      this._bindVideo(nextVideo);
    }

    if (nextId === this.videoId) {
      if (videoChanged) {
        const params = computeOnePassParams(this.state);
        if (!params.bypass && !this.workletReady) {
          await this._ensureAttached();
        }
        this._applyToAudioAndVideo();
      }
      return;
    }

    this.videoId = nextId;
    const prefs = await loadGlobalPrefs();
    this.persistAcrossSongs = prefs.persistAcrossSongs;
    const savedVideoState = prefs.persistAcrossSongs
      ? null
      : await loadSavedVideoEntry(this.videoId);

    this.state = resolveNextVideoState({
      prevState: this.state,
      savedVideoState,
      prefs,
    });

    const params = computeOnePassParams(this.state);
    if (!params.bypass) {
      await this._ensureAttached();
    }
    this._flushWorklet();
    this._applyToAudioAndVideo();
    this._notifyBadge();
  }

  _bindVideo(video) {
    if (this.video === video) return;
    // Remove old listeners
    for (const [el, evt, fn] of this._videoListeners) {
      el.removeEventListener(evt, fn);
    }
    this._videoListeners = [];
    this.video = video;
    if (!video) return;

    const add = (evt, fn) => {
      video.addEventListener(evt, fn);
      this._videoListeners.push([video, evt, fn]);
    };

    add('play', () => {
      if (this.ctx && this.ctx.state === 'suspended') {
        this.ctx.resume().catch(() => {});
      }
      this._applyVideoRate();
    });

    add('loadedmetadata', () => {
      this._applyVideoRate();
    });

    add('seeking', () => {
      this._flushWorklet();
    });

    add('ratechange', () => {
      if (this._applyingRate) return;
      // If we are actively processing (not bypassed and not in an ad),
      // keep YouTube's internal resets from overriding our exact speed.
      const effectiveParams = this._effectiveParams();
      if (!effectiveParams.bypass && Math.abs(video.playbackRate - effectiveParams.videoRate) > 1e-3) {
        this._applyVideoRate();
      }
    });
  }

  async _ensureAttached() {
    if (!this.video) {
      this._bindVideo(findMainYouTubeVideo());
    }
    if (!this.video) return false;

    const existing = attachedElements.get(this.video);
    if (existing && existing.workletReady) {
      this.ctx = existing.ctx;
      this.source = existing.source;
      this.dryGain = existing.dryGain;
      this.wetGain = existing.wetGain;
      this.worklet = existing.worklet;
      this.workletReady = true;
      return true;
    }

    if (this.attachPromise) return this.attachPromise;

    this.attachPromise = (async () => {
      try {
        this.attachError = null;
        let entry = attachedElements.get(this.video);
        if (!entry) {
          const ctx = new AudioContext({ latencyHint: 'interactive' });
          const source = ctx.createMediaElementSource(this.video);
          const dryGain = ctx.createGain();
          const wetGain = ctx.createGain();

          // Start 100% dry so audio never drops while WASM initializes (or if worklet fails)
          dryGain.gain.value = 1.0;
          wetGain.gain.value = 0.0;
          source.connect(dryGain);
          dryGain.connect(ctx.destination);

          // Register immediately after createMediaElementSource so we never double-attach
          entry = { ctx, source, dryGain, wetGain, worklet: null, workletReady: false };
          attachedElements.set(this.video, entry);
        }

        const { ctx, source, dryGain, wetGain } = entry;
        this.ctx = ctx;
        this.source = source;
        this.dryGain = dryGain;
        this.wetGain = wetGain;

        // Load Signalsmith core first, then unified AudioWorklet processor
        const ssCoreUrl = chrome.runtime.getURL('worklet/signalsmith-core.js');
        const procUrl = chrome.runtime.getURL('worklet/processor.js');
        const rbWasmUrl = chrome.runtime.getURL('worklet/rubberband.wasm');

        await addWorkletModuleSafe(ctx.audioWorklet, ssCoreUrl);
        await addWorkletModuleSafe(ctx.audioWorklet, procUrl);

        const worklet = new AudioWorkletNode(ctx, 'youtube-stretch-processor', {
          numberOfInputs: 1,
          numberOfOutputs: 1,
          outputChannelCount: [2],
          channelCount: 2,
          channelCountMode: 'explicit',
        });

        source.connect(worklet);
        worklet.connect(wetGain);
        wetGain.connect(ctx.destination);

        entry.worklet = worklet;
        this.worklet = worklet;

        // Wait for WASM engine initialization before engaging wet path
        const rbResp = await fetch(rbWasmUrl);
        const rbWasmBytes = await rbResp.arrayBuffer();

        await new Promise((resolve) => {
          const timeout = setTimeout(resolve, 3000);
          worklet.port.onmessage = (ev) => {
            const msg = ev.data;
            if (msg?.type === 'status') {
              this.engineStatus = {
                readyEngines: msg.readyEngines || {},
                activeEngine: msg.activeEngine || null,
                sampleRate: msg.sampleRate || ctx.sampleRate,
                latencyMs: msg.latencyMs || 0,
                underruns: msg.underruns || 0,
                errors: msg.errors,
              };
              if (!entry.workletReady && msg.activeEngine) {
                entry.workletReady = true;
                this.workletReady = true;
                clearTimeout(timeout);
                resolve();
              }
            }
          };
          worklet.port.postMessage({ type: 'init', rbWasmBytes }, [rbWasmBytes]);
        });

        if (ctx.state === 'suspended') {
          ctx.resume().catch(() => {});
        }
        return true;
      } catch (err) {
        this.attachError = String(err?.message || err);
        console.error('[youtube-pitch-speed] attach failed:', err);
        return false;
      } finally {
        this.attachPromise = null;
      }
    })();

    return this.attachPromise;
  }

  _effectiveParams() {
    if (this._adActive) {
      return computeOnePassParams({ ...this.state, enabled: false });
    }
    return computeOnePassParams(this.state);
  }

  _applyVideoRate() {
    if (!this.video) return;
    const params = this._effectiveParams();
    this._applyingRate = true;
    try {
      // Only set preservesPitch=false once the worklet is actually ready to pitch-compensate,
      // otherwise keep preservesPitch=true during the brief WASM init window.
      const useWorklet = !params.bypass && this.workletReady;
      const targetPreservesPitch = useWorklet ? params.videoPreservesPitch : true;
      const targetRate = params.bypass ? 1.0 : params.videoRate;

      if ('preservesPitch' in this.video) {
        this.video.preservesPitch = targetPreservesPitch;
      } else if ('webkitPreservesPitch' in this.video) {
        this.video.webkitPreservesPitch = targetPreservesPitch;
      }
      if (Math.abs(this.video.playbackRate - targetRate) > 1e-4) {
        this.video.playbackRate = targetRate;
      }
    } finally {
      this._applyingRate = false;
    }
  }

  _applyToAudioAndVideo() {
    const params = this._effectiveParams();
    this._applyVideoRate();

    if (!this.ctx || !this.worklet || !this.dryGain || !this.wetGain) return;

    if (this.ctx.state === 'suspended' && !params.bypass) {
      this.ctx.resume().catch(() => {});
    }

    const useWet = !params.bypass && this.workletReady;
    this.worklet.port.postMessage({
      type: 'params',
      params: useWet ? params : { ...params, bypass: true },
    });

    const now = this.ctx.currentTime;
    this.dryGain.gain.cancelScheduledValues(now);
    this.wetGain.gain.cancelScheduledValues(now);
    this.dryGain.gain.setValueAtTime(this.dryGain.gain.value, now);
    this.wetGain.gain.setValueAtTime(this.wetGain.gain.value, now);
    this.dryGain.gain.linearRampToValueAtTime(useWet ? 0.0 : 1.0, now + CROSSFADE_SEC);
    this.wetGain.gain.linearRampToValueAtTime(useWet ? 1.0 : 0.0, now + CROSSFADE_SEC);
  }

  _flushWorklet() {
    if (this.worklet && this.workletReady) {
      this.worklet.port.postMessage({ type: 'flush' });
    }
  }

  _notifyBadge() {
    try {
      chrome.runtime.sendMessage({
        type: 'badge-update',
        state: this.state,
        bypass: this._effectiveParams().bypass,
      }).catch(() => {});
    } catch {
      // Extension context may have reloaded
    }
  }

  async updateState(patch = {}) {
    const { persistAcrossSongs, ...audioPatch } = patch;
    if (persistAcrossSongs !== undefined) {
      this.persistAcrossSongs = Boolean(persistAcrossSongs);
    }
    this.state = normalizeState({ ...this.state, ...audioPatch });
    const params = computeOnePassParams(this.state);
    if (!params.bypass && !this.workletReady) {
      await this._ensureAttached();
    }
    this._applyToAudioAndVideo();
    this._notifyBadge();
    await saveVideoState(this.videoId, this.state, {
      persistAcrossSongs: this.persistAcrossSongs,
    });
    return this.getSnapshot();
  }

  getSnapshot() {
    if (!this.video) {
      this._bindVideo(findMainYouTubeVideo());
    }
    const params = this._effectiveParams();
    return {
      videoId: this.videoId,
      hasVideo: Boolean(this.video || findMainYouTubeVideo()),
      adActive: this._adActive,
      state: this.state,
      persistAcrossSongs: this.persistAcrossSongs,
      bypass: params.bypass,
      workletReady: this.workletReady,
      attachError: this.attachError,
      engineStatus: this.engineStatus,
    };
  }
}
