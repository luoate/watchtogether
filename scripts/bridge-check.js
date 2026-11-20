// Verifies the service-worker side of the x.com bridge without a real browser:
// tab ranking, the ping handshake, and content-script re-injection after an
// extension update. Uses the real apps/extension/src/feed.js.
import fs from 'node:fs';
import vm from 'node:vm';

const state = {
  tabs: [],
  // tabId -> { version, search, userMedia, feed, tweet } | undefined (no live listener)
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
    hasUserMedia: bridge.userMedia,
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

const { BRIDGE_VERSION, searchVideosFromTab, userMediaFromTab, fetchRelatedFromTab, fetchTweetFromTab } =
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
    version: BRIDGE_VERSION, search: true, userMedia: true, feed: true, tweet: true, ...extra,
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

// 1b. The media-timeline request carries its own capability and payload.
reset();
state.tabs = [{ id: 1, active: true, index: 0 }];
healthy(1);
state.actions.set(1, { ok: true, items: [{ id: 'clip' }], cursor: 'OLDER' });
{
  const result = await userMediaFromTab({ handle: ' Alice ', cursor: 'C1' });
  assert(result.items[0].id === 'clip', 'the media timeline returns items');
  assert(result.cursor === 'OLDER', 'the media timeline returns its cursor');
}

// 1c. A tab whose content script predates the media timeline is re-injected.
reset();
state.tabs = [{ id: 2, active: true, index: 0 }];
healthy(2, { userMedia: false });
state.onInject = (tabId) => {
  healthy(tabId);
  state.actions.set(tabId, { ok: true, items: [{ id: 'upgraded' }], cursor: '' });
};
{
  const result = await userMediaFromTab({ handle: 'alice' });
  assert(state.injected.join(',') === '2', 'a bridge without userMedia is re-injected');
  assert(result.items[0].id === 'upgraded', 'the timeline request runs after the upgrade');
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
    async searchVideos(query, cursor, options) { apiCalls.push(['search', query, cursor, options]); return { items: [{ id: 'video' }], cursor: 'next' }; },
    async userMedia(handle, cursor) { apiCalls.push(['userMedia', handle, cursor]); return { items: [{ id: 'clip' }], cursor: 'older' }; },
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
  assert(pong.hasUserMedia, 'real content script advertises the media timeline');
  const result = await send({ type: 'wt-search', query: '  cats\n videos  ', cursor: 'page2', product: 'Latest' });
  assert(result.ok && result.items[0].id === 'video', 'real search handler returns results');
  assert(apiCalls[0][1] === 'cats  videos' && apiCalls[0][2] === 'page2', 'real bridge sanitizes and forwards query/cursor');
  assert(apiCalls[0][3]?.product === 'Latest', 'real bridge forwards the search product');
  const media = await send({ type: 'wt-user-media', handle: '@Alice! ', cursor: 'CUR' });
  assert(media.ok && media.items[0].id === 'clip' && media.cursor === 'older',
    'real media-timeline handler returns results');
  assert(apiCalls[1][1] === 'Alice' && apiCalls[1][2] === 'CUR',
    'the bridge sanitizes the handle and forwards the cursor');
  const badHandle = await send({ type: 'wt-user-media', handle: '///' });
  assert(!badHandle.ok && /invalid handle/.test(badHandle.error), 'an unusable handle is refused');
  delete context.XRF_API.userMedia;
  const missing = await send({ type: 'wt-user-media', handle: 'alice' });
  assert(!missing.ok && /所需能力/.test(missing.error), 'missing capability returns an actionable response');
  delete context.XRF_API.searchVideos;
  const missingSearch = await send({ type: 'wt-search', query: 'cats' });
  assert(!missingSearch.ok && /所需能力/.test(missingSearch.error), 'missing capability returns an actionable response');
}

// The follow fetcher prefers the author's media timeline and falls back to
// search when X refuses it. Runs the real follow-feed.js against stub bridges.
{
  const fetchSource = fs.readFileSync('apps/extension/src/follow-feed.js', 'utf8');

  function runFetch(timeline, search) {
    const calls = [];
    const context = vm.createContext({});
    const bindings = {
      FOLLOW_EXCLUDE_MAX: 40,
      FOLLOW_FETCH_MAX: 8,
      FOLLOW_ITEMS_PER_HANDLE: 10,
      FOLLOW_PAGE_MAX_PAGES: 4,
      FOLLOW_PAGE_SIZE: 10,
      compareIds: (a, b) => (String(a).length !== String(b).length
        ? String(a).length - String(b).length
        : (a < b ? -1 : a > b ? 1 : 0)),
      followQuery: (handles) => handles.map((h) => `from:${h}`).join(' OR ') + ' filter:videos',
      followQueryBatches: (handles) => [handles],
      groupFollowItems: () => [],
      normalizeHandle: (v) => String(v || '').trim().replace(/^@+/, ''),
      pageFollowItems: (items, exclude, limit) => items
        .filter((item) => !exclude.includes(item.id))
        .slice(0, limit),
      searchVideosFromTab: (options) => { calls.push(['search', options]); return search(options); },
      userMediaFromTab: (options) => { calls.push(['timeline', options]); return timeline(options); },
    };
    for (const [key, value] of Object.entries(bindings)) {
      if (typeof value === 'function') context[`__bind_${key}`] = value;
    }
    const install = Object.entries(bindings)
      .map(([key, value]) => `globalThis.${key} = ${typeof value === 'function' ? `__bind_${key}` : JSON.stringify(value)};`)
      .join('\n');
    vm.runInContext(install, context);
    // Rewrite the module's import statements into bindings on globalThis.
    const body = fetchSource
      .replace(/import\s*\{[\s\S]*?\}\s*from\s*'\.\/follows\.js';/, '')
      .replace(/import\s*\{[\s\S]*?\}\s*from\s*'\.\/feed\.js';/, '')
      .replace(/export\s+async\s+function/, 'async function');
    vm.runInContext(body, context, { filename: 'follow-feed.js' });
    return { fetchFollowFeed: context.fetchFollowFeed, calls };
  }

  const item = (id) => ({
    id,
    screenName: 'alice',
    text: `video ${id}`,
    video: {
      poster: 'https://pbs.twimg.com/p.jpg',
      aspect: [16, 9],
      variants: [{ url: `https://video.twimg.com/${id}.mp4`, bitrate: 1000 }],
    },
  });

  // a. The timeline answers: only timeline calls are made.
  {
    const { fetchFollowFeed, calls } = runFetch(
      async ({ cursor }) => ({
        items: Array.from({ length: 10 }, (_, i) => item(`1000${i}`)).reverse(),
        cursor: cursor ? '' : 'T-CUR',
      }),
      async () => { throw new Error('search must not run'); },
    );
    const reply = await fetchFollowFeed({ handles: ['alice'] });
    assert(calls.every(([kind]) => kind === 'timeline'), 'a working timeline excludes search');
    assert(reply.groups[0].items.length === 10, 'the timeline fills a full page');
    assert(reply.groups[0].cursor === 'T-CUR', 'the timeline cursor reaches the reply');
  }

  // b. The timeline is refused: the whole page falls back to search.
  {
    const { fetchFollowFeed, calls } = runFetch(
      async () => { throw new Error('X refused the request'); },
      async ({ cursor }) => ({
        items: Array.from({ length: 10 }, (_, i) => item(`2000${i}`)).reverse(),
        cursor: cursor ? '' : 'S-CUR',
      }),
    );
    const reply = await fetchFollowFeed({ handles: ['alice'] });
    assert(calls[0][0] === 'timeline', 'the timeline is tried first');
    assert(calls.slice(1).every(([kind]) => kind === 'search'), 'search takes over after a refusal');
    assert(reply.groups[0].items.length === 10, 'the fallback fills a full page');
    assert(reply.groups[0].cursor === 'S-CUR', 'the fallback cursor reaches the reply');
  }

  // c. Paging continues: the next refresh refetches the page and excludes.
  {
    const { fetchFollowFeed, calls } = runFetch(
      async ({ cursor }) => {
        // One 20-item page, so the first call takes the newest ten and leaves
        // the rest on X's page — an empty cursor that means "come back", not
        // "the end".
        return { items: Array.from({ length: 20 }, (_, i) => item(`3000${String(i).padStart(2, '0')}`)).reverse(), cursor: cursor || '' };
      },
      async () => { throw new Error('unused'); },
    );
    const first = await fetchFollowFeed({ handles: ['alice'] });
    assert(first.groups[0].cursor === '' && first.groups[0].exhausted === false,
      'a page with videos left is not exhausted');
    const second = await fetchFollowFeed({
      handles: ['alice'],
      cursor: first.groups[0].cursor,
      exclude: first.groups[0].items.map((i) => i.id),
    });
    const firstIds = new Set(first.groups[0].items.map((entry) => entry.id));
    assert(second.groups[0].items.length === 10, 'the refetch fills the next ten');
    assert(!second.groups[0].items.some((entry) => firstIds.has(entry.id)),
      'the refetch skips the ids the first page showed');
    assert(second.groups[0].exhausted, 'the second page ends the author\'s timeline');
    assert(calls.every(([kind]) => kind === 'timeline'), 'paging never falls back mid-stream');
    assert(calls.length === 2, 'two refreshes are two timeline calls');
  }
}

console.log(`bridge-check: ${passed} assertions passed`);