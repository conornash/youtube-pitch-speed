// MV3 Service Worker: toolbar badge updates + keyboard command forwarding.

function formatBadge(state, bypass) {
  if (bypass || !state || !state.enabled) return '';
  if (state.semitones !== 0) {
    return state.semitones > 0 ? `+${state.semitones}` : `${state.semitones}`;
  }
  if (state.cents !== 0) {
    return `${state.cents > 0 ? '+' : ''}${state.cents}c`;
  }
  if (Math.abs(state.speed - 1.0) >= 0.005) {
    return `${Math.round(state.speed * 100)}`;
  }
  return '';
}

async function updateTabBadge(tabId, state, bypass) {
  if (!tabId) return;
  const text = formatBadge(state, bypass);
  try {
    await chrome.action.setBadgeText({ tabId, text });
    if (text) {
      await chrome.action.setBadgeBackgroundColor({ tabId, color: '#2563eb' });
      await chrome.action.setBadgeTextColor({ tabId, color: '#ffffff' });
    }
  } catch {
    // Tab may have closed
  }
}

chrome.runtime.onMessage.addListener((msg, sender) => {
  if (msg?.type === 'badge-update' && sender.tab?.id) {
    updateTabBadge(sender.tab.id, msg.state, msg.bypass);
  }
});

chrome.commands.onCommand.addListener(async (command) => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id || !tab.url?.startsWith('https://www.youtube.com/')) return;

  const map = {
    'pitch-up': { deltaSemitones: 1 },
    'pitch-down': { deltaSemitones: -1 },
    'speed-up': { deltaSpeed: 0.05 },
    'speed-down': { deltaSpeed: -0.05 },
    'toggle-bypass': { toggleEnabled: true },
  };
  const payload = map[command];
  if (!payload) return;

  try {
    await chrome.tabs.sendMessage(tab.id, { type: 'nudge', ...payload });
  } catch {
    // Content script not ready on this tab
  }
});
