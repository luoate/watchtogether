// Verifies x.com GraphQL operation lookup without a browser: the tolerant
// bundle parser, the persisted last-good queryId, and the live retry. Uses the
// real apps/extension/content/xapi.js inside a vm context.
import fs from 'node:fs';
import vm from 'node:vm';

const source = fs.readFileSync('apps/extension/content/xapi.js', 'utf8');

let passed = 0;
function assert(condition, message) {
  if (!condition) throw new Error(message);
  passed += 1;
}

const CDN = 'https://abs.twimg.com/responsive-web/client-web/';
const MAIN = `${CDN}main.abc123.js`;
const SEARCH_CHUNK = `${CDN}bundle.SearchTimeline.beefa.js`;
const SHELL = [
  'twitter-site-verification loading-x-anim',
  MAIN,
  '({1:"ondemand.s",2:"bundle.SearchTimeline"})[e]||e)+"."+({1:"dead",2:"beef"})[e]+"a.js"',
].join('\n');

function makeStorage(initial = {}) {
  const data = { ...initial };
  return {
    data,
    async get(key) {
      if (typeof key === 'string') return key in data ? { [key]: data[key] } : {};
      if (Array.isArray(key)) {
        return Object.fromEntries(key.filter(k => k in data).map(k => [k, data[k]]));
      }
      return { ...data };
    },
    async set(entries) {
      Object.assign(data, entries);
    },
  };
}

// A vm context is cheap and gives each scenario a fresh opCache/shellPromise.
function loadApi({ storage, shell = SHELL, chunks = {}, offline = false, calls = [] }) {
  const fetchImpl = async (url) => {
    calls.push(url);
    if (offline) throw new Error('offline');
    if (url.endsWith('/home') || url.endsWith('/i/jf/')) {
      if (!shell) throw new Error('no shell');
      return { ok: true, text: async () => shell };
    }
    const body = chunks[url];
    if (body === undefined) return { ok: false, text: async () => '' };
    return { ok: true, text: async () => body };
  };
  const context = vm.createContext({
    chrome: { storage: { local: storage } },
    fetch: fetchImpl,
    // Unref the per-fetch timeouts so the check exits immediately.
    setTimeout: (fn, ms) => {
      const timer = setTimeout(fn, ms);
      timer.unref?.();
      return timer;
    },
    clearTimeout,
    DOMParser: class {
      parseFromString() { return {}; }
    },
    console,
    URL,
  });
  vm.runInContext(source, context, { filename: 'xapi.js' });
  return { api: context.XRF_API, calls };
}

// 1. The compact format X emitted when this code was written.
{
  const { api } = loadApi({ storage: makeStorage() });
  const found = api._internal.findOpInSource(
    'queryId:"abc-123",operationName:"SearchTimeline",operationType:"query",'
      + 'metadata:{featureSwitches:["a","b"]}',
    'SearchTimeline',
  );
  assert(found?.id === 'abc-123', 'strict format reads the queryId');
  assert(found?.method === 'GET', 'strict format reads the method');
  assert(found?.features?.join(',') === 'a,b', 'strict format reads the feature switches');
}

// 2. X reordered the fields. Pick the queryId that belongs to this operation,
//    not the neighboring one.
{
  const { api } = loadApi({ storage: makeStorage() });
  const src = 'queryId:"NEIGHBOR",operationName:"Other",operationType:"query",'
    + 'operationName:"SearchTimeline",foo:"bar",queryId:"TARGET",operationType:"query"';
  const found = api._internal.findOpInSource(src, 'SearchTimeline');
  assert(found?.id === 'TARGET', 'reordered fields pair the nearest queryId');
}

// 3. A queryId hundreds of bytes away belongs to some other operation.
{
  const { api } = loadApi({ storage: makeStorage() });
  const src = `operationName:"SearchTimeline"${'y'.repeat(520)}queryId:"TOOFAR"`;
  assert(api._internal.findOpInSource(src, 'SearchTimeline') === null, 'distant queryId is not paired');
}

// 4. Nothing to find.
{
  const { api } = loadApi({ storage: makeStorage() });
  assert(api._internal.findOpInSource('queryId:"x",operationName:"Other"', 'SearchTimeline') === null,
    'a missing operation returns null');
}

// 5. A live lookup finds the id and remembers it for the next page load.
{
  const storage = makeStorage();
  const chunks = {
    [MAIN]: 'var a={metadata:{featureSwitches:["f1"]},operationName:"SearchTimeline",'
      + 'queryId:"LIVEqid123",operationType:"query"}',
  };
  const { api, calls } = loadApi({ storage, chunks });
  const op = await api._internal.resolveOp('SearchTimeline');
  assert(op.id === 'LIVEqid123', 'live lookup resolves the queryId');
  assert(op.method === 'GET', 'live lookup resolves the method');
  assert(op.features?.includes('f1'), 'live lookup keeps the discovered features');
  const saved = storage.data['wtOp:SearchTimeline'];
  assert(saved?.id === 'LIVEqid123', 'live queryId is persisted');
  assert(calls.some(url => url === MAIN), 'the shell bundle was scanned');
}

// 6. When the shell cannot be loaded, the last good id is used instead.
{
  const storage = makeStorage({
    'wtOp:SearchTimeline': { id: 'STOREDqid', features: ['old'], at: Date.now() },
  });
  const { api, calls } = loadApi({ storage, offline: true });
  const op = await api._internal.resolveOp('SearchTimeline');
  assert(op.id === 'STOREDqid', 'stored queryId is the fallback');
  assert(op.features?.includes('old'), 'stored features are reused');
  // Initial attempt only: the fallback filled the id, so no forced retry.
  assert(calls.filter(url => url.endsWith('/home')).length === 1,
    'stored id prevents the extra live retry');
}

// 7. An expired stored id is ignored, and the forced retry still terminates.
{
  const storage = makeStorage({
    'wtOp:SearchTimeline': { id: 'STALEqid', features: [], at: Date.now() - 15 * 24 * 60 * 60 * 1000 },
  });
  const { api, calls } = loadApi({ storage, offline: true });
  const op = await api._internal.resolveOp('SearchTimeline');
  assert(op.id === '', 'expired stored id is not used');
  assert(calls.filter(url => url.endsWith('/home')).length === 2,
    'an unresolved operation retries once, then stops');
}

// 8. Id-less results are not cached, so the next request tries again.
{
  const { api, calls } = loadApi({ storage: makeStorage(), offline: true });
  await api._internal.resolveOp('SearchTimeline');
  await api._internal.resolveOp('SearchTimeline');
  assert(calls.filter(url => url.endsWith('/home')).length === 4,
    'an unresolved operation is not cached');
}

// 9. A later page load starts from the remembered id after a failed lookup.
{
  const first = makeStorage();
  const { api } = loadApi({
    storage: first,
    chunks: {
      [MAIN]: 'operationName:"SearchTimeline",queryId:"PERSISTqid",operationType:"query"',
    },
  });
  await api._internal.resolveOp('SearchTimeline');
  const second = makeStorage({ 'wtOp:SearchTimeline': first.data['wtOp:SearchTimeline'] });
  const { api: api2 } = loadApi({ storage: second, offline: true });
  const op = await api2._internal.resolveOp('SearchTimeline');
  assert(op.id === 'PERSISTqid', 'a later page load falls back to the remembered id');
}

console.log(`xapi-check: ${passed} assertions passed`);
