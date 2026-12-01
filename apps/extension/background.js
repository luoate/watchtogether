import { refreshLegacySettings, restoreAgent, startAgent } from './src/agent.js';
import {
  getSiteAccess,
  saveSiteAccess,
  restoreComputer,
  saveComputerSettings,
  startComputer,
} from './src/computer.js';
import { fetchFollowFeed } from './src/follow-feed.js';
import { loadAgentSettings } from './src/settings.js';
import { SITE_ORIGINS } from './src/sites-origins.js';

const ALLOWED_ORIGINS = new Set([
  'http://localhost:5173',
  'http://127.0.0.1:5173',
  'http://10.122.226.75:5173',
  'http://127.0.0.1:8787',
  ...SITE_ORIGINS,
]);

chrome.runtime.onMessageExternal.addListener((message, sender, sendResponse) => {
  if (!message || (message.type !== 'wt-pair' && message.type !== 'wt-follow-feed')) return false;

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

  // The follow list stays on this machine: the page asks the extension directly
  // instead of sending a room message, so no other participant learns it.
  if (message.type === 'wt-follow-feed') {
    fetchFollowFeed({
      handles: message.handles,
      cursor: message.cursor,
      exclude: message.exclude,
      limit: message.limit,
    })
      .then((result) => sendResponse({ ok: true, ...result }))
      .catch((error) => sendResponse({
        ok: false,
        error: String(error?.message || error).slice(0, 400),
      }));
    return true;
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

  // Computer pairing is one-time and global: the extension stays online, serves
  // every room the account can see, and keeps the credential in local storage.
  const pairing = message.mode === 'computer' || Boolean(message.computerToken)
    ? startComputer({
      serverUrl: message.serverUrl,
      agentUrl: message.agentUrl,
      computerToken: message.computerToken,
    })
    : startAgent(message);

  pairing
    .then(() => sendResponse({ ok: true }))
    .catch((error) => sendResponse({
      ok: false,
      error: String(error?.message || error),
    }));
  return true;
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === 'wt-site-access') {
    if (sender.url !== chrome.runtime.getURL('status.html') || sender.id !== chrome.runtime.id) return false;
    const action = message.input === undefined ? getSiteAccess(message.site)
      : saveSiteAccess(message.site, message.input).then(status => { void refreshLegacySettings(); return status; });
    action.then(status => sendResponse({ ok: true, ...status }))
      .catch(error => sendResponse({ ok: false, error: error.message }));
    return true;
  }
  if (message?.type === 'wt-get-settings') {
    loadAgentSettings()
      .then((settings) => sendResponse({ ok: true, settings }))
      .catch((error) => sendResponse({
        ok: false,
        error: String(error?.message || error),
      }));
    return true;
  }
  if (message?.type === 'wt-save-settings') {
    saveComputerSettings(message.settings)
      .then((settings) => sendResponse({ ok: true, settings }))
      .catch((error) => sendResponse({
        ok: false,
        error: String(error?.message || error),
      }));
    return true;
  }
  if (message?.type !== 'wt-reconnect') return false;
  Promise.all([restoreAgent(true), restoreComputer(true)])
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
  restoreComputer().catch(() => {});
});

ensureAlarm();
restoreAgent().catch(() => {});
restoreComputer().catch(() => {});
