// Verifies the service-worker side of the x.com bridge without a real browser:
// tab ranking, the ping handshake, and content-script re-injection after an
// extension update. Uses the real apps/extension/src/feed.js.
import fs from 'node:fs';
import vm from 'node:vm';

const state = {
  tabs: [],
  // tabId -> { version, search, feed, tweet } | undefined (no live listener)
  bridges: new Map(),
  // tabId -> reply for a real action, undefined means the port is dead
  actions: new Map(),
  injected: [],
  injectFails: false,
  onInject: null,
  created: [],
  updates: [],
  reloaded: [],
  createFails: false,
  nextTabId: 100,
  onCreate: null,
  onReload: null,
};

function bridgeReply(bridge) {
  return {
    ok: true,
    pong: true,
    bridgeVersion: bridge.version,
    hasSearch: bridge.search,
    hasFeed: bridge.feed,
    hasTweet: bridge.tweet,
  };
}

globalThis.chrome = {
  runtime: { lastError: undefined },
  tabs: {
    async query() {
      return state.tabs.map((tab) => ({ ...tab }));
    },
    async get(tabId) {
      const tab = state.tabs.find((item) => item.id === tabId);
      if (!tab) throw new Error(`No tab with id: ${tabId}`);
      return { ...tab, status: tab.status || 'complete' };
    },
    async create({ url, active }) {
      if (state.createFails) throw new Error('tabs.create is unavailable');
      const tab = {
        id: state.nextTabId,
        url,
        active: Boolean(active),
        index: state.tabs.length,
        status: 'complete',
      };
      state.nextTabId += 1;
      state.tabs.push(tab);
      state.created.push({ ...tab });
      state.onCreate?.(tab);
      return { ...tab };
    },
    async update(tabId, props) {
      state.updates.push({ tabId, ...props });
    },
    async reload(tabId) {
      state.reloaded.push(tabId);
      state.onReload?.(tabId);
    },
    onUpdated: {
      addListener() {},
      removeListener() {},
    },
    sendMessage(tabId, message, callback) {
      if (message?.type === 'wt-ping') {
        const bridge = state.bridges.get(tabId);
        if (!bridge) {
          chrome.runtime.lastError = {
            message: 'Could not establish connection. Receiving end does not exist.',
          };
          callback(undefined);
          chrome.runtime.lastError = undefined;
          return;
        }
        callback(bridgeReply(bridge));
        return;
      }

      const reply = state.actions.get(tabId);
      if (!reply) {
        chrome.runtime.lastError = {
          message: 'The message port closed before a response was received.',
        };
        callback(undefined);
        chrome.runtime.lastError = undefined;
        return;
      }
      callback(reply);
    },
  },
  scripting: {
    async executeScript({ target }) {
      state.injected.push(target.tabId);
      if (state.injectFails) throw new Error('Cannot access contents of the page.');
      state.onInject?.(target.tabId);
    },
  },
};

const { BRIDGE_VERSION, searchVideosFromTab, fetchRelatedFromTab, fetchTweetFromTab } =
  await import('../apps/extension/src/feed.js');

let passed = 0;
function assert(condition, message) {
  if (!condition) throw new Error(message);
  passed += 1;
}

function reset() {
  state.tabs = [];
  state.bridges.clear();
  state.actions.clear();
  state.injected = [];
  state.injectFails = false;
  state.onInject = null;
  state.created = [];
  state.updates = [];
  state.reloaded = [];
  state.createFails = false;
  state.onCreate = null;
  state.onReload = null;
}

function healthy(tabId, extra = {}) {
  state.bridges.set(tabId, {
    version: BRIDGE_VERSION, search: true, feed: true, tweet: true, ...extra,
  });
}

async function expectError(fn, pattern) {
  try {
    await fn();
  } catch (error) {
    assert(pattern.test(String(error.message)), `unexpected error: ${error.message}`);
    return;
  }
  throw new Error(`expected an error matching ${pattern}`);
}

// 1. A healthy tab answers the ping and gets the request.
reset();
state.tabs = [{ id: 1, active: true, index: 0 }];
healthy(1);
state.actions.set(1, { ok: true, items: [{ id: 'a' }], cursor: 'CUR' });
{
  const result = await searchVideosFromTab({ query: 'cats' });
  assert(result.items.length === 1, 'healthy tab returns items');
  assert(result.cursor === 'CUR', 'healthy tab returns cursor');
  assert(state.injected.length === 0, 'healthy tab is not re-injected');
  assert(state.created.length === 0, 'an existing x.com tab means no new tab is opened');
}

// 2. A dead active tab does not block a healthy background tab.
reset();
state.tabs = [
  { id: 2, active: true, index: 0 },
  { id: 3, active: false, index: 1, lastAccessed: 10 },
];
healthy(3);
state.actions.set(3, { ok: true, items: [{ id: 'b' }], cursor: '' });
{
  const result = await searchVideosFromTab({ query: 'cats' });
  assert(result.items[0].id === 'b', 'background healthy tab is used');
  assert(state.injected.length === 0, 'dead active tab is not injected when another tab answers');
}

// 3. Two healthy tabs: the active one wins.
reset();
state.tabs = [
  { id: 4, active: false, index: 0, lastAccessed: 999 },
  { id: 5, active: true, index: 1 },
];
healthy(4);
healthy(5);
state.actions.set(4, { ok: true, items: [{ id: 'background' }], cursor: '' });
state.actions.set(5, { ok: true, items: [{ id: 'active' }], cursor: '' });
{
  const result = await searchVideosFromTab({ query: 'cats' });
  assert(result.items[0].id === 'active', 'active tab is preferred');
}

// 4. A bridge from before this version answers the ping but lacks search:
//    re-inject, then run the request.
reset();
state.tabs = [{ id: 6, active: true, index: 0 }];
healthy(6, { search: false });
state.onInject = (tabId) => {
  healthy(tabId);
  state.actions.set(tabId, { ok: true, items: [{ id: 'upgraded' }], cursor: '' });
};
{
  const result = await searchVideosFromTab({ query: 'cats' });
  assert(state.injected.join(',') === '6', 'stale bridge is re-injected');
  assert(result.items[0].id === 'upgraded', 'request retried after re-injection');
}

// 5. A tab with no live content script at all is repaired without a reload.
reset();
state.tabs = [{ id: 7, active: true, index: 0 }];
state.onInject = (tabId) => {
  healthy(tabId);
  state.actions.set(tabId, { ok: true, tweet: { id: 't', video: { variants: [] } } });
};
{
  const result = await fetchTweetFromTab({ tweetId: '123456789' });
  assert(result.id === 't', 'tweet request works after injection');
  assert(state.injected.join(',') === '7', 'missing bridge is re-injected');
}

// 6. Injection failure falls back to trying the tabs and says what to do.
reset();
state.tabs = [{ id: 8, active: true, index: 0 }];
state.injectFails = true;
{
  await expectError(
    () => fetchRelatedFromTab({ seedId: '123456789', seedHandle: 'user', cursor: '' }),
    /刷新该 x\.com 标签页/,
  );
  assert(state.injected.join(',') === '8', 'fallback still attempted injection');
}

// 7. A GraphQL/X error must not trigger a pointless re-injection.
reset();
state.tabs = [{ id: 9, active: true, index: 0 }];
healthy(9);
state.actions.set(9, { ok: false, error: 'X rate limit reached. Wait a few minutes and try again.' });
{
  await expectError(() => searchVideosFromTab({ query: 'cats' }), /rate limit/);
  assert(state.injected.length === 0, 'GraphQL errors are not treated as bridge failures');
}

// 8. A tab can die after answering the ping. Try another known healthy tab.
reset();
state.tabs = [{ id: 10, active: true }, { id: 11 }];
healthy(10);
healthy(11);
state.injectFails = true;
state.actions.set(11, { ok: true, items: [{ id: 'fallback' }], cursor: '' });
{
  const result = await searchVideosFromTab({ query: 'cats' });
  assert(result.items[0].id === 'fallback', 'another healthy tab handles a dead action channel');
}

// 9. A pong after injection is insufficient when search is still missing.
reset();
state.tabs = [{ id: 12, active: true }, { id: 13 }];
state.onInject = tabId => {
  healthy(tabId, { search: tabId === 13 });
  if (tabId === 13) state.actions.set(tabId, { ok: true, items: [{ id: 'capable' }], cursor: '' });
};
{
  const result = await searchVideosFromTab({ query: 'cats' });
  assert(result.items[0].id === 'capable', 'post-injection capability is checked');
  assert(state.injected.join(',') === '12,13', 'repair continues to the second candidate');
}

// 10. No x.com tab at all: open one in the background and use it.
reset();
state.onCreate = (tab) => {
  healthy(tab.id);
  state.actions.set(tab.id, { ok: true, items: [{ id: 'auto-opened' }], cursor: 'AUTO' });
};
{
  const result = await searchVideosFromTab({ query: 'cats' });
  assert(state.created.length === 1, 'a missing x.com tab is opened automatically');
  assert(state.created[0].url === 'https://x.com/home', 'the automatic tab opens x.com');
  assert(state.created[0].active === false, 'the automatic tab does not take focus');
  assert(state.updates.some((entry) => entry.tabId === state.created[0].id && entry.autoDiscardable === false),
    'the automatic tab is protected from discarding');
  assert(state.injected.length === 0, 'the freshly loaded tab needs no re-injection');
  assert(result.items[0].id === 'auto-opened', 'the request runs in the automatic tab');
}

// 11. If the browser refuses to open a tab, the error still tells the user what to do.
reset();
state.createFails = true;
{
  await expectError(
    () => searchVideosFromTab({ query: 'cats' }),
    /无法在后台打开 x\.com 页面/,
  );
}

// 12. A tab discarded by Chrome's memory saver is reloaded automatically.
reset();
state.tabs = [{ id: 14, active: false, discarded: true }];
state.onReload = (tabId) => {
  healthy(tabId);
  state.actions.set(tabId, { ok: true, items: [{ id: 'revived' }], cursor: '' });
};
{
  const result = await searchVideosFromTab({ query: 'cats' });
  assert(state.reloaded.join(',') === '14', 'a discarded tab is reloaded instead of asking the user to refresh');
  assert(state.injected.length === 0, 'reloading avoids re-injection');
  assert(result.items[0].id === 'revived', 'the request runs after the tab is revived');
}

// Exercise the real content script, rather than mocking its injection result.
{
  const listeners = new Set();
  const apiCalls = [];
  const context = vm.createContext({ chrome: { runtime: { onMessage: {
    addListener: listener => listeners.add(listener),
    removeListener: listener => listeners.delete(listener),
  } } }, XRF_API: {
    async searchVideos(query, cursor, options) { apiCalls.push([query, cursor, options]); return { items: [{ id: 'video' }], cursor: 'next' }; },
    async relatedVideos() { return { items: [], cursor: '' }; },
    async tweet() { return {}; },
  } });
  const source = fs.readFileSync('apps/extension/content/feed.js', 'utf8');
  vm.runInContext(source, context);
  vm.runInContext(source, context);
  assert(listeners.size === 1, 'real re-injection removes the previous listener');
  const send = message => new Promise(resolve => [...listeners][0](message, {}, resolve));
  const pong = await send({ type: 'wt-ping' });
  assert(pong.bridgeVersion === BRIDGE_VERSION && pong.hasSearch, 'real content script advertises search');
  const result = await send({ type: 'wt-search', query: '  cats\n videos  ', cursor: 'page2', product: 'Latest' });
  assert(result.ok && result.items[0].id === 'video', 'real search handler returns results');
  assert(apiCalls[0][0] === 'cats  videos' && apiCalls[0][1] === 'page2', 'real bridge sanitizes and forwards query/cursor');
  assert(apiCalls[0][2]?.product === 'Latest', 'real bridge forwards the search product');
  delete context.XRF_API.searchVideos;
  const missing = await send({ type: 'wt-search', query: 'cats' });
  assert(!missing.ok && /所需能力/.test(missing.error), 'missing capability returns an actionable response');
}

console.log(`bridge-check: ${passed} assertions passed`);
