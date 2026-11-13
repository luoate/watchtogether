// Verifies the service-worker side of the x.com bridge without a real browser:
// tab ranking, the ping handshake, and content-script re-injection after an
// extension update. Uses the real apps/extension/src/feed.js.

const state = {
  tabs: [],
  // tabId -> { version, search, feed, tweet } | undefined (no live listener)
  bridges: new Map(),
  // tabId -> reply for a real action, undefined means the port is dead
  actions: new Map(),
  injected: [],
  injectFails: false,
  onInject: null,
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

const { searchVideosFromTab, fetchRelatedFromTab, fetchTweetFromTab } =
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
}

function healthy(tabId, extra = {}) {
  state.bridges.set(tabId, {
    version: 2, search: true, feed: true, tweet: true, ...extra,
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

console.log(`bridge-check: ${passed} assertions passed`);
