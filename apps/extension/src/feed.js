// Service-worker side of the x.com bridge: use a logged-in x.com tab and ask
// its content script to run GraphQL. No X parsing happens in the server or in
// this worker. When no x.com tab exists, one background tab is opened quietly;
// it stays logged in with the user's own session and is reused by every room,
// so the user never has to keep an x.com page open by hand.

import { loadAgentSettings } from './settings.js';

const X_TAB_PATTERNS = [
  'https://x.com/*',
  'https://www.x.com/*',
  'https://twitter.com/*',
];

const MESSAGE_TIMEOUT_MS = 20_000;
// Two discovery pages must still fit within the page's 45-second timeout.
const REQUEST_BUDGET_MS = 20_000;
// A ping is only a liveness check, so it must not make a dead or discarded tab
// cost as much as a real GraphQL request.
const PING_TIMEOUT_MS = 2_000;
const MAX_TABS = 8;
// Keep in sync with content/feed.js. Bumping this makes the worker re-inject
// tabs that still run an older content script.
// Keep in sync with content/feed.js. Bumping this makes the worker re-inject
// tabs that still run an older content script.
export const BRIDGE_VERSION = 5;
const CONTENT_FILES = ['content/xapi.js', 'content/feed.js'];
const X_HOME_URL = 'https://x.com/home';
// Loading x.com cold (HTML, JS chunks, session restore) is slower than a
// request itself, but it should never leave the caller waiting forever.
const TAB_LOAD_TIMEOUT_MS = 15_000;

function sendToTab(tabId, payload, timeoutMs = MESSAGE_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error('x.com 标签页响应超时'));
    }, timeoutMs);

    try {
      chrome.tabs.sendMessage(tabId, payload, (reply) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const lastError = chrome.runtime.lastError;
        if (lastError) {
          reject(new Error(lastError.message));
          return;
        }
        resolve(reply);
      });
    } catch (error) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    }
  });
}

// Asks one tab what its content script can do. A tab that was already open
// when the extension was installed or updated has no live listener and does
// not answer; that is exactly the case the repair below fixes.
async function pingTab(tabId) {
  try {
    const reply = await sendToTab(tabId, { type: 'wt-ping' }, PING_TIMEOUT_MS);
    if (reply?.pong) {
      return {
        version: Number(reply.bridgeVersion) || 1,
        hasSearch: Boolean(reply.hasSearch),
        hasUserMedia: Boolean(reply.hasUserMedia),
        hasFeed: Boolean(reply.hasFeed),
        hasTweet: Boolean(reply.hasTweet),
        hasLike: Boolean(reply.hasLike),
      };
    }
  } catch {
    // No listener, dead port, or a discarded tab; the caller repairs it.
  }
  return null;
}

function supports(bridge, capability) {
  if (!bridge || bridge.version < BRIDGE_VERSION) return false;
  if (capability === 'search') return bridge.hasSearch;
  if (capability === 'userMedia') return bridge.hasUserMedia;
  if (capability === 'feed') return bridge.hasFeed;
  if (capability === 'tweet') return bridge.hasTweet;
  if (capability === 'like') return bridge.hasLike;
  return true;
}

// The tab the user is looking at is the best candidate: it is alive, its
// content script is warm, and injecting there is the least disruptive.
function rankTabs(tabs) {
  const score = (tab) => (tab.active ? 2 : 0) + (tab.highlighted ? 1 : 0);
  return tabs
    .filter((tab) => Number.isInteger(tab.id))
    .sort((a, b) => score(b) - score(a)
      || (Number(b.lastAccessed) || 0) - (Number(a.lastAccessed) || 0)
      || (Number(a.index) || 0) - (Number(b.index) || 0));
}

// Re-runs the two content files in the tab. This is how a tab that predates an
// extension update is repaired without reloading the page or losing its scroll
// position. It needs the "scripting" permission plus the x.com host grant.
async function repairTab(tabId, capability, deadline) {
  if (Date.now() >= deadline) return false;
  if (!chrome.scripting?.executeScript) return false;
  try {
    await chrome.scripting.executeScript({ target: { tabId }, files: CONTENT_FILES });
  } catch {
    return false;
  }
  return supports(await pingTab(tabId), capability);
}

async function tryAction(tabId, payload, deadline) {
  try {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return { ok: false, error: 'x.com 标签页响应超时' };
    const reply = await sendToTab(tabId, payload, Math.min(MESSAGE_TIMEOUT_MS, remaining));
    if (reply?.ok) return { ok: true, reply };
    return { ok: false, error: String(reply?.error || 'x.com 页面拒绝了请求') };
  } catch (error) {
    return { ok: false, error: String(error?.message || error) };
  }
}

// Errors that mean the bridge itself is broken, not that X rejected the
// request. Re-injecting fixes the former; doing it after a 429 or a GraphQL
// error only doubles the work.
const BRIDGE_FAILURE = /Could not establish connection|message port closed|Receiving end does not exist|标签页响应超时|页面脚本尚未加载|页面拒绝了请求|unexpected message/i;

function isBridgeFailure(message) {
  return BRIDGE_FAILURE.test(String(message || ''));
}

// One real request, with one repair-and-retry if the bridge failed. A page
// script that answered the ping can still lack an operation (for example an
// older xapi.js without searchVideos); re-injecting upgrades it.
async function askOnce(tabId, payload, action, capability, deadline) {
  const first = await tryAction(tabId, payload, deadline);
  if (first.ok) return first.reply;

  if (!isBridgeFailure(first.error)) {
    throw new Error(`${action}失败：${first.error}`);
  }

  if (await repairTab(tabId, capability, deadline)) {
    const second = await tryAction(tabId, payload, deadline);
    if (second.ok) return second.reply;
    throw new Error(`${action}失败：${second.error}。请刷新该 x.com 标签页后再试。`);
  }
  throw new Error(`${action}失败：${first.error}。请刷新该 x.com 标签页后再试。`);
}

let openingTab = null;

// A newly created tab is still loading its document when chrome.tabs.create()
// resolves. The content script is injected at document_idle, so waiting for
// "complete" avoids a pointless injection or a false "no listener" error.
function waitForTabLoad(tabId, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try { chrome.tabs.onUpdated?.removeListener?.(onUpdated); } catch { /* ignore */ }
      resolve();
    };
    const onUpdated = (id, info) => {
      if (id === tabId && info?.status === 'complete') finish();
    };
    try {
      chrome.tabs.onUpdated?.addListener?.(onUpdated);
    } catch {
      finish();
      return;
    }
    timer = setTimeout(finish, Math.max(500, timeoutMs));
    try {
      const pending = chrome.tabs.get?.(tabId);
      if (pending?.then) {
        pending.then((tab) => { if (!tab || tab.status === 'complete') finish(); }).catch(finish);
      }
    } catch {
      finish();
    }
  });
}

async function queryXTabs() {
  return rankTabs(await chrome.tabs.query({ url: X_TAB_PATTERNS }));
}

// Open one background x.com tab when the browser has none. The tab is not
// activated, keeps the user's login cookies, and is reused by later requests
// (including requests from other rooms). No hidden-window or offscreen trick is
// needed: X's transaction signer expects the page's own origin and session.
async function ensureXTab() {
  let tabs;
  try {
    tabs = await queryXTabs();
  } catch (error) {
    throw new Error(`无法查询 x.com 标签页：${error?.message || error}`);
  }
  if (tabs.length) return { tabs, opened: false };

  if (!(await loadAgentSettings()).autoOpenXTab) {
    throw new Error('没有可用的 x.com 标签页，且电脑端已关闭自动打开。请手动打开并登录 x.com 后重试。');
  }

  if (!chrome.tabs?.create) {
    throw new Error('当前浏览器不允许扩展打开标签页。请手动打开并登录 x.com 后重试。');
  }

  if (!openingTab) {
    openingTab = (async () => {
      // Another request may have opened a tab while this one waited for the
      // shared promise; do not open a second one.
      const existing = await queryXTabs();
      if (existing.length) return { tab: existing[0], opened: false };

      let tab;
      try {
        tab = await chrome.tabs.create({ url: X_HOME_URL, active: false });
      } catch (error) {
        throw new Error(`无法在后台打开 x.com 页面：${error?.message || error}`);
      }
      if (!Number.isInteger(tab?.id)) {
        throw new Error('无法在后台打开 x.com 页面：浏览器没有返回标签页');
      }
      // Memory saver would discard an idle tab; a discarded tab cannot answer
      // the ping and would make every later request pay the cold-start cost.
      try { await chrome.tabs.update(tab.id, { autoDiscardable: false }); } catch { /* best effort */ }
      await waitForTabLoad(tab.id, TAB_LOAD_TIMEOUT_MS);
      return { tab, opened: true };
    })().finally(() => { openingTab = null; });
  }

  const result = await openingTab;
  return {
    tabs: rankTabs([{ ...result.tab, active: false }]),
    opened: result.opened,
  };
}

// A tab discarded by memory saver has no content script to answer the ping.
// Reloading it restores the page (and the login) without asking the user to
// find and refresh the tab themselves.
async function reviveDiscardedTab(pings, capability, deadline) {
  const entry = pings.find(item => item.tab.discarded && !supports(item.bridge, capability));
  if (!entry || !chrome.tabs?.reload) return null;
  try {
    await chrome.tabs.reload(entry.tab.id);
    await waitForTabLoad(entry.tab.id, Math.min(10_000, Math.max(1000, deadline - Date.now())));
  } catch {
    return null;
  }
  return supports(await pingTab(entry.tab.id), capability) ? entry.tab.id : null;
}

async function askReadyTabs(tabs, payload, action, capability, deadline) {
  const candidates = tabs.slice(0, MAX_TABS);
  // Ping in parallel: an inactive or discarded tab never blocks the request.
  const pings = await Promise.all(candidates.map(async (tab) => ({
    tab,
    bridge: await pingTab(tab.id),
  })));

  let lastError = '未知错误';
  const ready = pings.filter(entry => supports(entry.bridge, capability)).slice(0, 2);
  for (const entry of ready) {
    try { return await askOnce(entry.tab.id, payload, action, capability, deadline); }
    catch (error) {
      if (!isBridgeFailure(error.message)) throw error;
      lastError = String(error.message);
    }
    if (Date.now() >= deadline) break;
  }
  if (ready.length) throw new Error(`${lastError}。请刷新已登录的 x.com 标签页后再试。`);

  const revived = await reviveDiscardedTab(pings, capability, deadline);
  if (revived) {
    try { return await askOnce(revived, payload, action, capability, deadline); }
    catch (error) {
      if (!isBridgeFailure(error.message)) throw error;
      lastError = String(error.message);
    }
  }

  // Nothing answered with a current bridge: inject into the best candidates
  // (at most two, so a broken profile cannot turn one search into a tab sweep).
  let repaired = 0;
  for (const entry of pings) {
    if (repaired >= 2) break;
    repaired += 1;
    if (await repairTab(entry.tab.id, capability, deadline)) {
      try { return await askOnce(entry.tab.id, payload, action, capability, deadline); }
      catch (error) {
        if (!isBridgeFailure(error.message)) throw error;
        lastError = String(error.message);
      }
    }
    if (Date.now() >= deadline) break;
  }

  // Scripting is unavailable (missing permission or a tab Chrome refuses to
  // script). Fall back to the old behaviour, then explain what to do.
  for (const entry of pings.slice(0, 2)) {
    const result = await tryAction(entry.tab.id, payload, deadline);
    if (result.ok) return result.reply;
    lastError = result.error;
    if (!isBridgeFailure(lastError)) throw new Error(`${action}失败：${lastError}`);
    if (Date.now() >= deadline) break;
  }
  throw new Error(`${action}失败：${lastError}。扩展已尝试重新注入脚本；如果仍然失败，请刷新该 x.com 标签页后再试。`);
}

async function askXTabs(payload, action, capability) {
  const { tabs, opened } = await ensureXTab();
  const deadline = Date.now() + REQUEST_BUDGET_MS;
  try {
    return await askReadyTabs(tabs, payload, action, capability, deadline);
  } catch (error) {
    if (opened && /401|403|not logged in|登录|登录状态/i.test(String(error?.message))) {
      throw new Error(`${error.message}。扩展已在后台打开 x.com；请在这个标签页登录后重试。`);
    }
    throw error;
  }
}

export async function fetchRelatedFromTab({ seedId, seedHandle, cursor }) {
  const reply = await askXTabs(
    { type: 'wt-feed', seedId, seedHandle, cursor },
    '从 x.com 获取相关视频',
    'feed',
  );
  return {
    items: Array.isArray(reply.items) ? reply.items : [],
    cursor: typeof reply.cursor === 'string' ? reply.cursor : '',
  };
}

export async function searchVideosFromTab({ query, cursor, product }) {
  const reply = await askXTabs(
    { type: 'wt-search', query, cursor, product },
    '在 x.com 搜索视频',
    'search',
  );
  return {
    items: Array.isArray(reply.items) ? reply.items : [],
    cursor: typeof reply.cursor === 'string' ? reply.cursor : '',
  };
}

// One author's media timeline. Used by the follow refresh for exact
// chronology; search stays as the fallback when X refuses this operation.
export async function userMediaFromTab({ handle, cursor }) {
  const reply = await askXTabs(
    { type: 'wt-user-media', handle, cursor },
    '在 x.com 读取作者视频时间线',
    'userMedia',
  );
  return {
    items: Array.isArray(reply.items) ? reply.items : [],
    cursor: typeof reply.cursor === 'string' ? reply.cursor : '',
  };
}

export async function fetchTweetFromTab({ tweetId }) {
  const reply = await askXTabs(
    { type: 'wt-tweet', tweetId },
    '用 x.com 登录态解析这条推文',
    'tweet',
  );
  if (!reply.tweet || typeof reply.tweet !== 'object') {
    throw new Error('x.com 没有返回可用的推文数据');
  }
  return reply.tweet;
}

export async function setLikeFromTab({ tweetId, liked = true }) {
  const reply = await askXTabs(
    { type: 'wt-like', tweetId, liked: Boolean(liked) },
    '同步喜欢状态到 x.com',
    'like',
  );
  return {
    tweetId: String(tweetId || ''),
    liked: Boolean(reply?.liked ?? liked),
  };
}

// The XProvider interface consumed by packages/agent-core, backed by the
// logged-in x.com tab bridge above.
export function createTabXProvider() {
  return {
    fetchRelated: input => fetchRelatedFromTab(input),
    searchVideos: input => searchVideosFromTab(input),
    userMedia: input => userMediaFromTab(input),
    fetchTweet: input => fetchTweetFromTab(input),
    setLike: input => setLikeFromTab(input),
  };
}
