import { restoreAgent, startAgent } from './src/agent.js';
import { SITE_ORIGINS } from './src/sites-origins.js';

const ALLOWED_ORIGINS = new Set([
  'http://localhost:5173',
  'http://127.0.0.1:5173',
  'http://127.0.0.1:8787',
  ...SITE_ORIGINS,
]);

chrome.runtime.onMessageExternal.addListener((message, sender, sendResponse) => {
  if (!message || message.type !== 'wt-pair') return false;

  let origin = sender.origin || '';
  if (!origin && sender.url) {
    try {
      origin = new URL(sender.url).origin;
    } catch {
      origin = '';
    }
  }
  if (!ALLOWED_ORIGINS.has(origin)) {
    sendResponse({ ok: false, error: `origin_not_allowed:${origin || 'unknown'}` });
    return false;
  }

  try {
    const api = new URL(message.serverUrl);
    const agent = new URL(message.agentUrl);
    if (SITE_ORIGINS.includes(origin) && (api.origin !== origin || agent.origin !== origin)) {
      throw new Error('hosted_pairing_origin_mismatch');
    }
    if (!SITE_ORIGINS.includes(origin) && !['localhost', '127.0.0.1'].includes(api.hostname)) {
      throw new Error('local_pairing_origin_mismatch');
    }
  } catch (error) {
    sendResponse({ ok: false, error: String(error.message || error) });
    return false;
  }

  startAgent(message)
    .then(() => sendResponse({ ok: true }))
    .catch((error) => sendResponse({
      ok: false,
      error: String(error?.message || error),
    }));
  return true;
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type !== 'wt-reconnect') return false;
  restoreAgent(true)
    .then(() => sendResponse({ ok: true }))
    .catch((error) => sendResponse({
      ok: false,
      error: String(error?.message || error),
    }));
  return true;
});

function ensureAlarm() {
  chrome.alarms.create('wt-keepalive', { periodInMinutes: 1 });
}

chrome.runtime.onInstalled.addListener(ensureAlarm);
chrome.runtime.onStartup.addListener(ensureAlarm);
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== 'wt-keepalive') return;
  restoreAgent().catch(() => {});
});

ensureAlarm();
restoreAgent().catch(() => {});
