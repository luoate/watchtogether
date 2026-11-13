// Service-worker side of the x.com bridge: find a logged-in x.com tab and ask
// its content script to run GraphQL. No X parsing happens in the server or in
// this worker.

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
const BRIDGE_VERSION = 2;
const CONTENT_FILES = ['content/xapi.js', 'content/feed.js'];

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
        hasFeed: Boolean(reply.hasFeed),
        hasTweet: Boolean(reply.hasTweet),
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
  if (capability === 'feed') return bridge.hasFeed;
  if (capability === 'tweet') return bridge.hasTweet;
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

async function askXTabs(payload, action, capability) {
  const deadline = Date.now() + REQUEST_BUDGET_MS;
  let tabs;
  try {
    tabs = rankTabs(await chrome.tabs.query({ url: X_TAB_PATTERNS }));
  } catch (error) {
    throw new Error(`无法查询 x.com 标签页：${error?.message || error}`);
  }

  if (!tabs.length) {
    throw new Error('没有找到 x.com 标签页。请在电脑的 Chrome 中打开并登录 x.com，刷新页面后重试。');
  }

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

export async function searchVideosFromTab({ query, cursor }) {
  const reply = await askXTabs(
    { type: 'wt-search', query, cursor },
    '在 x.com 搜索视频',
    'search',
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
