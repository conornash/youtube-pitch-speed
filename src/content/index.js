// Content script entrypoint on https://www.youtube.com/*

import { DEFAULT_STATE } from '../shared/dsp-math.js';
import { YouTubeAudioController } from './controller.js';

if (!globalThis.__ytPitchSpeedLoaded) {
  globalThis.__ytPitchSpeedLoaded = true;
  const controller = new YouTubeAudioController();

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || typeof msg !== 'object') return false;

    if (msg.type === 'get-state') {
      sendResponse(controller.getSnapshot());
      return false;
    }

    if (msg.type === 'set-state') {
      controller.updateState(msg.patch || {}).then(sendResponse);
      return true;
    }

    if (msg.type === 'reset-state') {
      controller
        .updateState({
          enabled: true,
          speed: DEFAULT_STATE.speed,
          semitones: DEFAULT_STATE.semitones,
          cents: DEFAULT_STATE.cents,
        })
        .then(sendResponse);
      return true;
    }

    if (msg.type === 'nudge') {
      const cur = controller.state;
      const patch = {};
      if (msg.deltaSpeed) patch.speed = Math.round((cur.speed + msg.deltaSpeed) * 100) / 100;
      if (msg.deltaSemitones) patch.semitones = cur.semitones + msg.deltaSemitones;
      if (msg.toggleEnabled) patch.enabled = !cur.enabled;
      controller.updateState(patch).then(sendResponse);
      return true;
    }

    return false;
  });
}
