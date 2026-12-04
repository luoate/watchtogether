// Offline checks for apps/daemon phase 3.
//
// Covers the loopback console, its request guards, log tailing and redaction,
// sleep/wake detection, the Windows autostart task files and the non-
// interactive `wt-daemon init`. Nothing here talks to X or starts a browser;
// the real `start` wiring is exercised by the live smoke test.

import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { runInNewContext } from 'node:vm';
import { fileURLToPath } from 'node:url';

import {
  hostAllowed,
  originAllowed,
  startAdminServer,
} from '../apps/daemon/src/admin-http.js';
import { createDirectHLSService } from '../apps/daemon/src/direct-hls.js';
import { createClockWatch } from '../apps/daemon/src/clock-watch.js';
import {
  CONFIG_LIMITS,
  DEFAULT_CONFIG,
  applyConfigPatch,
  effectiveSiteProxy,
  normalizeConfig,
  redactConfigForAdmin,
  resetConfigToDefaults,
  restartRequiredFields,
} from '../apps/daemon/src/config.js';
import {
  detectSiteForHost,
  resolveProxyPolicy,
} from '../apps/daemon/src/proxied-fetch.js';
import { createSiteAuth } from '../apps/daemon/src/site-auth.js';
import { Gate, XDirectProvider } from '../apps/daemon/src/x-direct.js';
import { HybridXProvider } from '../apps/daemon/src/x-hybrid.js';
import { readRecentLogs } from '../apps/daemon/src/logs.js';
import { createLogger } from '../apps/daemon/src/logger.js';
import { createMemoryProbe } from '../apps/daemon/src/process-info.js';
import { createSiteSessions } from '../apps/daemon/src/site-session.js';
import { MemoryStore } from '../apps/daemon/src/storage.js';
import {
  buildLaunchScript,
  buildTaskXml,
  installService,
  serviceStatus,
  uninstallService,
  TASK_NAME,
} from '../apps/daemon/src/service.js';

let passed = 0;
function assert(condition, message) {
  if (!condition) throw new Error(message);
  passed += 1;
}

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-admin-check-'));
const scriptPath = path.join(root, 'apps', 'daemon', 'bin', 'wt-daemon.js');

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function rawRequest({ port, method = 'GET', path: requestPath = '/', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const request = http.request({
      host: '127.0.0.1',
      port,
      method,
      path: requestPath,
      headers,
    }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => resolve({
        status: response.statusCode,
        headers: response.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    request.on('error', reject);
    request.end(body === null ? undefined : body);
  });
}

async function jsonRequest(options) {
  const body = options.body === undefined
    ? null
    : (typeof options.body === 'string' ? options.body : JSON.stringify(options.body));
  const response = await rawRequest({
    ...options,
    headers: {
      ...(body === null ? {} : { 'Content-Type': 'application/json' }),
      ...(options.headers || {}),
    },
    body,
  });
  let json = null;
  try {
    json = JSON.parse(response.body);
  } catch {
    json = null;
  }
  return { ...response, json };
}

// ---------------------------------------------------------------------------
// 1. Loopback guards
// ---------------------------------------------------------------------------

{
  assert(hostAllowed('127.0.0.1:4319', 4319), 'loopback host with port is allowed');
  assert(hostAllowed('localhost:4319', 4319), 'localhost host is allowed');
  assert(hostAllowed('[::1]:4319', 4319), 'IPv6 loopback host is allowed');
  assert(hostAllowed('127.0.0.1', 4319), 'host without a port is allowed');
  assert(!hostAllowed('evil.example:4319', 4319), 'a remote Host name is rejected');
  assert(!hostAllowed('127.0.0.1:9999', 4319), 'a Host with the wrong port is rejected');
  assert(!hostAllowed('', 4319), 'an empty Host is rejected');
  assert(!hostAllowed('127.0.0.1.evil.com:4319', 4319), 'a lookalike host is rejected');

  assert(originAllowed('', 4319), 'a missing Origin is allowed for non-browser clients');
  assert(originAllowed('http://127.0.0.1:4319', 4319), 'the console origin is allowed');
  assert(originAllowed('http://localhost:4319', 4319), 'localhost origin is allowed');
  assert(!originAllowed('https://evil.example', 4319), 'a remote Origin is rejected');
  assert(!originAllowed('http://127.0.0.1:9999', 4319), 'an Origin with the wrong port is rejected');
  assert(!originAllowed('null', 4319), 'an opaque Origin is rejected');
}

// ---------------------------------------------------------------------------
// 2. Local console endpoints
// ---------------------------------------------------------------------------

const dataDir = path.join(tmpRoot, 'data');
fs.mkdirSync(path.join(dataDir, 'logs'), { recursive: true });
const today = new Date();
const pad = n => String(n).padStart(2, '0');
const logName = `daemon-${today.getFullYear()}-${pad(today.getMonth() + 1)}-${pad(today.getDate())}.log`;
fs.writeFileSync(
  path.join(dataDir, 'logs', logName),
  Array.from({ length: 150 }, (_, i) => `line ${i + 1}`).join('\n'),
);

const calls = [];
const loginStorage = new MemoryStore();
let biliResponse = { code: -101, data: { isLogin: false } };
let accountControl = 'none';
let backgroundGuest = false;
let youtubeLogin;
let douyinCookies = null;
let douyinMetaHtml = null;
const openProfiles = new Set();
function launchSiteFixture(_exe, args) {
  calls.push(['site-window', args]);
  const child = new EventEmitter();
  const profile = args.find(arg => arg.startsWith('--user-data-dir='));
  assert(!openProfiles.has(profile), 'only one browser process may hold a site profile');
  openProfiles.add(profile);
  child.once('exit', () => openProfiles.delete(profile));
  const reader = new PassThrough();
  let url = args.at(-1);
  let homeUrl = 'about:blank';
  async function reply(command) {
    const { id, method, params } = command;
    let result = {};
    if (method === 'Browser.close') calls.push(['site-close', profile]);
    if (method === 'Target.getTargets') result = { targetInfos: [{ type: 'page', targetId: 'page', url }] };
    if (method === 'Target.createTarget') {
      if (params.background) {
        result = { targetId: 'homepage' };
      } else {
        url = params.url;
        calls.push(['site-tab', url]);
        result = { targetId: 'page' };
      }
    }
    if (method === 'Target.attachToTarget') result = { sessionId: params.targetId };
    if (method === 'Page.navigate') { homeUrl = params.url; result = { frameId: 'frame' }; }
    if (method === 'Page.getFrameTree') result = { frameTree: { frame: { id: 'frame' } } };
    if (method === 'Page.createIsolatedWorld') result = { executionContextId: 1 };
    if (method === 'Network.getCookies' || method === 'Storage.getCookies') {
      result = douyinCookies ? { cookies: douyinCookies } : {};
    }
    if (method === 'Runtime.evaluate') {
      const value = await runInNewContext(params.expression, {
        location: new URL(command.sessionId === 'homepage' ? homeUrl : url), URL, AbortSignal,
        fetch: async () => ({ ok: true, json: async () => biliResponse }),
        window: { ytcfg: { get: key => key === 'LOGGED_IN' ? youtubeLogin : undefined } },
        document: { visibilityState: 'visible', readyState: 'complete', querySelector(selector) {
          if (douyinMetaHtml && selector.includes('og:title') && douyinMetaHtml.title) {
            return { content: douyinMetaHtml.title + ' | 抖音' };
          }
          if (douyinMetaHtml?.universal && selector.includes('__UNIVERSAL_DATA_FOR_REHYDRATION__')) {
            return { textContent: JSON.stringify(douyinMetaHtml.universal) };
          }
          return null;
        }, querySelectorAll(selector) {
          if (douyinMetaHtml?.universal && selector.includes('__UNIVERSAL_DATA_FOR_REHYDRATION__')) {
            return [{ textContent: JSON.stringify(douyinMetaHtml.universal) }];
          }
          if (selector.includes('a[href*="modal_id="]')) {
            return ['/video/7356906132482428172', '/?modal_id=7356906132482428172', '/note/7356906132482428173', 'https://other.invalid/video/7356906132482428174'].map(href =>
              Object.assign(new URL(href, homeUrl), { title: '海岸日出', closest: () => null, querySelector: () => null }));
          }
          if (selector.includes('.bili-feed-card')) return [{ querySelector(css) {
            if (css.includes('/video/BV')) return new URL('/video/BV1xx411c7mF/', homeUrl);
            if (css.includes('space.bilibili')) return new URL('https://space.bilibili.com/123/');
            return { textContent: css.includes('author') ? '测试作者' : '首页推荐视频' };
          } }];
          const control = backgroundGuest && command.sessionId === 'homepage' ? 'top-login-button' : accountControl;
          return selector.includes(control) ? [{ getClientRects: () => [1] }] : [];
        } },
        getComputedStyle: () => ({ visibility: 'visible' }),
      });
      result = { result: { value } };
    }
    reader.write(JSON.stringify({ id, result }) + '\0');
  }
  const writer = new Writable({
    write(chunk, _encoding, done) { reply(JSON.parse(chunk.toString().replace(/\0$/, ''))).then(() => done(), done); },
    final(done) { reader.end(); child.emit('exit', 0); done(); },
  });
  child.stdio = [null, null, null, writer, reader];
  return child;
}
const siteSessionOptions = { dataDir, storage: loginStorage, browserPath: () => process.execPath, launch: launchSiteFixture };
const siteSessions = await createSiteSessions(siteSessionOptions);
const settings = { exploreTopics: ['Cats'], relatedEnabled: true, exploreEnabled: true, autoOpenXTab: true };
const daemonConfig = normalizeConfig({
  serverUrl: 'https://example.test',
  account: { username: 'admin', password: 'secret' },
  computerToken: 't'.repeat(40),
  proxy: { url: 'http://127.0.0.1:7890', scope: 'x-only' },
});
const stateValue = {
  now: 1,
  serverUrl: 'https://example.test',
  computer: { online: true, keyId: 'key-1', rooms: [] },
  engine: { engine: 'direct', direct: {}, browser: {} },
  x: { cookies: 3, login: true, names: ['auth_token'], screenName: 'tester' },
  admin: { host: '127.0.0.1', port: 0 },
};
const streamingPath = path.join(dataDir, 'streaming.json');
let hlsProxy = { url: '', scope: 'x-only' };
const streaming = createDirectHLSService(streamingPath, {
  proxyConfig: () => hlsProxy,
  async loadProxyPage(page, hosts, signal, proxyUrl) {
    assert(proxyUrl === 'http://127.0.0.1:7890', 'HLS uses the local daemon proxy address');
    assert(hosts.has(page.hostname));
    return { page, html: '<div class="video"><a href="/via-proxy">代理获取</a></div>' };
  },
  async loadPage(page) {
    if (page.pathname === '/timeout') throw new DOMException('The operation was aborted', 'AbortError');
    return {
      page,
      html: '<div class="video"><a href="/play-one">示例片</a></div><a rel="next" href="/list?p=2">下一页</a>',
    };
  },
  browserCatalog: {
    async loadList(page, profile) {
      assert(profile.catalog.linkSelector === '.video a[href]');
      return {
        page: page.href,
        links: [{ href: '/rendered', title: '浏览器加载' }, { href: 'https://foreign.example.test/play' }],
        nextHref: '/list?p=2',
      };
    },
  },
});

const admin = await startAdminServer({
  config: { adminHttp: { enabled: true, host: '127.0.0.1', port: 0 } },
  dataDir,
  port: 0,
  state: () => stateValue,
  actions: {
    getStreaming: () => streaming.getConfig(),
    saveStreaming: ({ config, revision }) => streaming.saveConfig(config, revision),
    previewStreaming: ({ config, index }) => streaming.preview(config, index),
    async reconnect() {
      calls.push(['reconnect']);
      return {};
    },
    async loginX() {
      calls.push(['login']);
      return { ok: true, verified: true, cookies: 5, screenName: 'tester' };
    },
    openSite(site, view, instance) {
      return siteSessions.open(site, view, instance);
    },
    getSiteAuth() {
      calls.push(['get-site-auth']);
      return { siteAuth: { x: { site: 'x', key: 'x', state: 'signedIn', account: '@tester', hasSessionData: true } } };
    },
    async siteLogin(site, opts) {
      calls.push(['site-login', site, opts]);
      return { ok: true, site };
    },
    async siteVerify(site, opts) {
      calls.push(['site-verify', site, opts]);
      return { ok: true, site, checked: true, auth: { site, state: 'signedIn' } };
    },
    async siteLogout(site, opts) {
      calls.push(['site-logout', site, opts]);
      return { ok: true, site, auth: { site, state: 'idle' } };
    },
    async verifyAllSites() {
      calls.push(['verify-all']);
      return { ok: true, results: [{ site: 'x', ok: true }] };
    },
    importCookies(text) {
      calls.push(['cookie', text]);
      return { format: 'pair', accepted: 2, total: 2, login: true };
    },
    async testX() {
      calls.push(['test']);
      return { ok: true, engine: 'direct', screenName: 'tester' };
    },
    async switchDirect() {
      calls.push(['direct']);
      return { ok: true, engine: 'direct' };
    },
    shutdown() {
      calls.push(['shutdown']);
      return { ok: true };
    },
    getSettings() {
      calls.push(['get-settings']);
      return { settings, defaults: { ...settings, exploreTopics: [] } };
    },
    async saveSettings(input) {
      calls.push(['save-settings', input]);
      return { ...settings, ...input };
    },
    async resetSettings(input) {
      calls.push(['reset-settings', input]);
      return { ...settings, exploreTopics: input.keepTopics ? settings.exploreTopics : [] };
    },
    getConfig() {
      calls.push(['get-config']);
      return {
        config: redactConfigForAdmin(daemonConfig),
        defaults: redactConfigForAdmin(DEFAULT_CONFIG),
        restartRequired: [],
      };
    },
    saveConfig(input) {
      calls.push(['save-config', input]);
      const next = applyConfigPatch(daemonConfig, input);
      return {
        config: redactConfigForAdmin(next),
        restartRequired: restartRequiredFields(next, daemonConfig),
      };
    },
    resetConfig() {
      calls.push(['reset-config']);
      const next = resetConfigToDefaults(daemonConfig);
      return { config: redactConfigForAdmin(next), restartRequired: [] };
    },
  },
});
const port = admin.port;

{
  const page = await rawRequest({ port, path: '/' });
  assert(page.status === 200, 'the console page loads');
  assert(/text\/html/.test(page.headers['content-type'] || ''), 'the page is HTML');
  assert(/default-src 'none'/.test(page.headers['content-security-policy'] || ''), 'the page sets a restrictive CSP');
  assert(page.body.includes('活跃房间'), 'the page shows the room section');
  assert(page.body.includes('btnReconnect') && page.body.includes('btnTest'), 'the page has the control buttons');
  assert(page.body.includes('本机配置（config.json）') && page.body.includes('btnSaveConfig'), 'the page has the local config section');
  assert(page.body.includes('href="#sites">站点管理</a>'), 'the console header links to site settings');
  assert(page.body.includes('href="#hls">HLS 站点</a>') && page.body.includes('id="hlsSave"'), 'the console exposes HLS settings');
  assert(page.body.indexOf('id="site-settings"') < page.body.indexOf('运行总览')
    && page.body.includes('<div class="site-disclosure"><div id="site-settings">'), 'site settings open on the first screen');
  assert(page.body.includes('<h2>全局默认策略</h2>') && page.body.includes('btnResetSettings'), 'the page has the account settings section');
  assert(page.body.includes('data-setting="maxQueueItems"') && page.body.includes('data-setting="prefetchTargetSeconds"'), 'the settings form is built from the shared schema');
  assert(page.body.includes('<summary>高级参数</summary>'), 'the advanced tunables live behind a disclosure');
  assert(!page.body.includes('auth_token='), 'the page embeds no cookie data');
  const initialStreaming = await jsonRequest({ port, path: '/api/streaming' });
  const newStreaming = {
    enabled: true,
    profiles: [{
      name: '示例站',
      pageHosts: ['player.example.test'], mediaHosts: ['cdn.example.test'],
      headers: { referer: 'page' },
      catalog: { url: 'https://player.example.test/list', linkSelector: '.video a[href]' },
    }],
  };
  assert(initialStreaming.status === 200 && initialStreaming.json.revision === 'missing', 'the initial empty profile is readable');
  const preview = await jsonRequest({ port, path: '/api/streaming/preview', method: 'POST', body: { config: newStreaming, index: 0 } });
  assert(preview.status === 200 && preview.json.items[0].text === '示例片' && preview.json.hasNext, 'list preview returns a video and next page state');
  async function previewCatalog(overrides, fields = {}) {
    const [profile] = newStreaming.profiles;
    return jsonRequest({
      port, path: '/api/streaming/preview', method: 'POST',
      body: { config: { ...newStreaming, profiles: [{ ...profile, ...fields, catalog: { ...profile.catalog, ...overrides } }] }, index: 0 },
    });
  }
  const timeoutPreview = await previewCatalog({ url: 'https://player.example.test/timeout' });
  assert(timeoutPreview.status === 422 && JSON.stringify(timeoutPreview.json).includes('直连列表页超时'), 'preview explains a direct request timeout');
  const browserPreview = await previewCatalog({ mode: 'browser' });
  assert(browserPreview.status === 200 && browserPreview.json.items.length === 1 &&
    browserPreview.json.items[0].text === '浏览器加载' && browserPreview.json.hasNext, 'browser preview filters links and resolves pagination');
  const missingProxy = await previewCatalog({}, { network: 'proxy' });
  assert(missingProxy.status === 422 && JSON.stringify(missingProxy.json).includes('填写并保存代理地址'), 'mandatory HLS proxy fails without a configured address');
  hlsProxy = { url: 'http://127.0.0.1:7890', scope: 'x-only' };
  const proxiedPreview = await previewCatalog({}, { network: 'proxy' });
  assert(proxiedPreview.status === 200 && proxiedPreview.json.items[0].text === '代理获取', 'explicit HLS proxy works with the X-only global scope');
  hlsProxy.scope = 'all';
  const inheritedProxy = await previewCatalog({});
  assert(inheritedProxy.status === 200 && inheritedProxy.json.items[0].text === '代理获取', 'HLS inherits the global all-sites policy');
  const overriddenProxy = await previewCatalog({}, { network: 'direct' });
  assert(overriddenProxy.status === 200 && overriddenProxy.json.items[0].text === '示例片', 'explicit HLS direct mode overrides global proxy scope');
  assert(!fs.existsSync(streamingPath), 'preview never saves an unsaved draft');
  const saveBody = { config: newStreaming, revision: initialStreaming.json.revision };
  const blockStreaming = await jsonRequest({ port, path: '/api/streaming', method: 'PUT', headers: { Origin: 'https://remote.example.test' }, body: saveBody });
  assert(blockStreaming.status === 403, 'streaming settings reject cross-site writes');
  const savedStreaming = await jsonRequest({ port, path: '/api/streaming', method: 'PUT', body: saveBody });
  assert(savedStreaming.status === 200 && fs.existsSync(streamingPath), 'valid HLS settings are written locally');
  const staleWrite = await jsonRequest({ port, path: '/api/streaming', method: 'PUT', body: saveBody });
  assert(staleWrite.status === 409, 'a stale draft cannot replace newer HLS settings');
  const invalidStreaming = await jsonRequest({
    port, path: '/api/streaming', method: 'PUT',
    body: { revision: savedStreaming.json.revision, config: { enabled: true, profiles: [{ ...newStreaming.profiles[0], catalog: { url: 'https://foreign.example.test/list' } }] } },
  });
  assert(invalidStreaming.status === 400, 'catalogs outside the playback host allowlist are rejected');

  // Unified site auth endpoints
  const authList = await jsonRequest({ port, path: '/api/sites/auth' });
  assert(authList.status === 200 && authList.json.siteAuth.x.state === 'signedIn', 'GET /api/sites/auth returns unified auth snapshot');
  const verifyRes = await jsonRequest({ port, path: '/api/sites/bilibili/verify', method: 'POST', body: { headless: true } });
  assert(verifyRes.status === 200 && verifyRes.json.ok === true, 'POST /api/sites/:site/verify works');
  const logoutRes = await jsonRequest({ port, path: '/api/sites/bilibili/logout', method: 'POST', body: {} });
  assert(logoutRes.status === 200 && logoutRes.json.auth.state === 'idle', 'POST /api/sites/:site/logout works');
  const verifyAllRes = await jsonRequest({ port, path: '/api/sites/verify-all', method: 'POST', body: {} });
  assert(verifyAllRes.status === 200 && verifyAllRes.json.results.length === 1, 'POST /api/sites/verify-all works');

  // Per-site proxy policy config & host routing
  const proxyCfg = applyConfigPatch(daemonConfig, {
    proxy: { url: 'http://127.0.0.1:7890', scope: 'x-only', sites: { bilibili: 'direct', youtube: 'proxy', douyin: 'direct' } },
  });
  assert(proxyCfg.proxy.sites.bilibili === 'direct', 'per-site proxy override accepts direct');
  assert(proxyCfg.proxy.sites.youtube === 'proxy', 'per-site proxy override accepts proxy');
  assert(effectiveSiteProxy(proxyCfg, 'bilibili') === '', 'effectiveSiteProxy returns empty string for direct');
  assert(effectiveSiteProxy(proxyCfg, 'youtube') === 'http://127.0.0.1:7890', 'effectiveSiteProxy returns proxy url for proxy');
  assert(effectiveSiteProxy(proxyCfg, 'x') === 'http://127.0.0.1:7890', 'effectiveSiteProxy inherits x-only for x');
  assert(detectSiteForHost('api.bilibili.com') === 'bilibili', 'detectSiteForHost detects bilibili');
  assert(detectSiteForHost('www.youtube.com') === 'youtube', 'detectSiteForHost detects youtube');
  assert(detectSiteForHost('x.com') === 'x', 'detectSiteForHost detects x');
  assert(resolveProxyPolicy('api.bilibili.com', proxyCfg) === 'direct', 'resolveProxyPolicy enforces per-site direct');
  assert(resolveProxyPolicy('www.youtube.com', proxyCfg) === 'proxy', 'resolveProxyPolicy enforces per-site proxy');
  assert(resolveProxyPolicy('x.com', proxyCfg) === 'proxy', 'resolveProxyPolicy routes x through proxy when inheriting x-only');
  assert(resolveProxyPolicy('www.twitch.tv', proxyCfg) === 'auto', 'resolveProxyPolicy uses auto for other sites when inheriting x-only');

  // SiteAuth facade unit check (X cookie + non-X session)
  {
    let xLoggedIn = true;
    const mockCookies = {
      hasLogin: () => xLoggedIn,
      count: () => (xLoggedIn ? 3 : 0),
      clear: () => { xLoggedIn = false; },
    };
    const mockSession = { screenName: 'alice' };
    const auth = await createSiteAuth({
      cookies: mockCookies,
      direct: { accountCheck: async () => ({ screenName: 'alice' }) },
      loginX: async () => ({ ok: true, verified: true }),
      siteSessions: {
        snapshot: () => ({}),
        hasProfile: () => false,
        open: async () => ({ state: 'waiting' }),
        verify: async () => ({ state: 'idle', checked: false }),
        logout: async () => ({ state: 'idle' }),
      },
      session: mockSession,
    });
    const snap = auth.snapshotAll();
    assert(snap.x.state === 'signedIn' && snap.x.account === '@alice', 'siteAuth reports signed-in X account');
    assert(snap.youtube.loginOptional === true, 'siteAuth marks youtube as loginOptional');
    await auth.logout('x');
    assert(auth.snapshot('x').state === 'idle' && mockSession.screenName === '', 'siteAuth logout clears X cookies and screenName');
  }

  const state = await jsonRequest({ port, path: '/api/state' });
  assert(state.status === 200 && state.json.computer.keyId === 'key-1', 'state comes from the injected provider');

  const logs = await jsonRequest({ port, path: '/api/logs?lines=100' });
  assert(logs.json.lines.length === 100, 'the log endpoint returns the requested tail');
  assert(logs.json.lines[99] === 'line 150', 'the log tail ends with the newest line');

  const getSettings = await jsonRequest({ port, path: '/api/settings' });
  assert(getSettings.json.settings.exploreTopics[0] === 'Cats', 'settings are readable');
  assert(Array.isArray(getSettings.json.defaults.exploreTopics), 'settings defaults accompany the current values');

  const put = await jsonRequest({ port, path: '/api/settings', method: 'PUT', body: { exploreTopics: ['space'] } });
  assert(put.status === 200 && put.json.settings.exploreTopics[0] === 'space', 'settings are writable');
  assert(calls.some(([name]) => name === 'save-settings'), 'the save action is called');

  const reset = await jsonRequest({ port, path: '/api/settings/reset', method: 'POST', body: {} });
  assert(reset.status === 200 && reset.json.settings.exploreTopics[0] === 'Cats', 'reset keeps topics by default');
  const resetCall = calls.filter(([name]) => name === 'reset-settings').at(-1);
  assert(resetCall && resetCall[1].keepTopics === true, 'reset defaults keepTopics');

  const resetAll = await jsonRequest({ port, path: '/api/settings/reset', method: 'POST', body: { keepTopics: false } });
  assert(resetAll.status === 200 && resetAll.json.settings.exploreTopics.length === 0, 'reset can clear topics');

  const configView = await jsonRequest({ port, path: '/api/config' });
  assert(configView.status === 200 && configView.json.config.account.username === 'admin', 'the config endpoint returns the console view');
  assert(configView.json.config.account.password === undefined, 'the config view hides the password');
  assert(configView.json.config.computerToken === undefined, 'the config view hides the computer token');
  assert(configView.json.config.hasComputerToken === true, 'the config view reports a stored token');
  assert(configView.json.defaults && configView.json.defaults.x.maxConcurrent === 2, 'defaults accompany the config view');

  const putConfig = await jsonRequest({
    port,
    path: '/api/config',
    method: 'PUT',
    body: { x: { maxConcurrent: 3 }, adminHttp: { port: 5000 } },
  });
  assert(putConfig.status === 200 && putConfig.json.config.x.maxConcurrent === 3, 'config edits are applied');
  assert(putConfig.json.restartRequired.includes('adminHttp.port'), 'a port change reports a restart');
  assert(calls.some(([name, input]) => name === 'save-config' && input.x?.maxConcurrent === 3), 'the config save action is called');

  const resetConfig = await jsonRequest({ port, path: '/api/config/reset', method: 'POST', body: {} });
  assert(resetConfig.status === 200 && resetConfig.json.config.x.maxConcurrent === 2, 'the reset endpoint returns defaults');
  assert(calls.some(([name]) => name === 'reset-config'), 'the config reset action is called');

  const post = async (requestPath, body = {}) => jsonRequest({ port, path: requestPath, method: 'POST', body });
  assert((await post('/api/reconnect')).json.ok, 'reconnect succeeds');
  assert((await post('/api/x/login')).json.verified, 'login returns the verification result');
  const profiles = new Set();
  for (const [site, instance, loginHost] of [
    ['youtube', undefined, 'accounts.google.com'], ['bilibili', undefined, 'passport.bilibili.com'],
    ['douyin', undefined, 'www.douyin.com'], ['tiktok', undefined, 'www.tiktok.com'],
    ['twitch', undefined, 'www.twitch.tv'], ['vimeo', undefined, 'vimeo.com'],
    ['peertube', 'framatube.org', 'framatube.org'], ['peertube', 'tilvids.com', 'tilvids.com'],
    ['peertube', 'peertube.tv', 'peertube.tv'],
  ]) {
    const endpoint = '/api/site-window/' + site;
    assert((await post(endpoint, { view: 'login', instance })).json.opened, site + ' launches a login window');
    const loginArgs = calls.at(-1)[1];
    assert(new URL(loginArgs.at(-1)).hostname === loginHost, site + ' opens its official login page');
    const profile = loginArgs.find(arg => arg.startsWith('--user-data-dir='));
    assert(profile && !profiles.has(profile), site + ' uses a separate browser profile');
    profiles.add(profile);
    assert((await post(endpoint, { view: 'home', instance })).json.opened, site + ' can reopen its homepage');
    const [event, homeUrl] = calls.at(-1);
    assert(event === 'site-tab' && new URL(homeUrl).pathname === '/', site + ' opens the homepage inside the same browser');
  }
  const launchCount = calls.length;
  for (const [site, view, instance] of [
    ['peertube', 'login', '../other'], ['peertube', 'login', 'example.org'], ['unknown', 'home'],
    ['x', 'login'], ['youtube', 'https://example.org/'], ['constructor', 'login'],
  ]) {
    assert((await post('/api/site-window/' + site, { view, instance })).status === 400, 'invalid browser target is rejected');
  }
  assert(calls.length === launchCount, 'invalid targets never launch the browser');
  async function waitForState(key, expected) {
    for (let i = 0; i < 120 && siteSessions.snapshot()[key].state !== expected; i++) await delay(50);
    assert(siteSessions.snapshot()[key].state === expected, key + ' detects ' + expected);
  }
  assert((await post('/api/site-window/bilibili', { view: 'login' })).json.opened, 'reopen login for auto-close test');
  await waitForState('bilibili', 'signedOut');
  biliResponse = { code: 0, data: { isLogin: true, privateField: 'fixture' } };
  await waitForState('bilibili', 'signedIn'); // The login window is rechecked automatically.
  // Confirming a login closes the dedicated window on its own (the profile
  // persists); the feed then relaunches the stored profile in the background.
  for (let i = 0; i < 100 && !calls.some(([name, profile]) => name === 'site-close' && profile.endsWith('bilibili')); i++) await delay(20);
  assert(calls.some(([name, profile]) => name === 'site-close' && profile.endsWith('bilibili')), 'confirmed login closes the dedicated browser');
  const [homePage, concurrentPage] = await Promise.all([siteSessions.accountHomes.bilibili.fetchPage(), siteSessions.accountHomes.bilibili.fetchPage()]);
  assert(homePage === concurrentPage && homePage.items[0]?.id === 'bilibili:BV1xx411c7mF'
    && homePage.items[0].authorId === '123' && homePage.items[0].text === '首页推荐视频', 'one authenticated page supplies clean playable cards to concurrent room requests');
  const restored = await createSiteSessions(siteSessionOptions);
  assert((await restored.accountHomes.bilibili.fetchPage()).items[0]?.handle === '测试作者', 'closed login window can reuse the stored profile for the feed');
  await restored.close();
  const confirmed = siteSessions.snapshot().bilibili.lastCheck;
  assert(confirmed.signedIn && confirmed.at > 0 && Object.keys(confirmed).length === 2, 'only a dated boolean is persisted');
  biliResponse = { code: -412, data: { isLogin: false } };
  await post('/api/site-window/bilibili', { view: 'home' });
  await waitForState('bilibili', 'unavailable');
  assert(siteSessions.snapshot().bilibili.lastCheck === confirmed, 'an inconclusive result preserves the dated last check');
  biliResponse = { code: -101, data: { isLogin: false } };
  await post('/api/site-window/bilibili', { view: 'home' });
  await waitForState('bilibili', 'signedOut');
  let guestRejected = false;
  try { await siteSessions.accountHomes.bilibili.fetchPage(); } catch (error) { guestRejected = error.message.includes('登录'); }
  assert(guestRejected, 'an anonymous homepage never becomes an account recommendation');
  accountControl = 'logged-in-container';
  await post('/api/site-window/peertube', { view: 'home', instance: 'tilvids.com' });
  await waitForState('tilvids.com', 'signedIn');
  assert(!siteSessions.snapshot()['peertube.tv'].lastCheck, 'a PeerTube result is isolated to its instance');
  youtubeLogin = true;
  await post('/api/site-window/youtube', { view: 'home' });
  await waitForState('youtube', 'signedIn');
  for (const [site, member, guest] of [
    ['twitch', 'user-menu-item-logout', 'login-button'], ['douyin', 'top-avatar', 'top-login-button'],
    ['tiktok', 'data-e2e="logout"', 'top-login-button'], ['vimeo', '/log_out', '/log_in'],
  ]) {
    accountControl = member;
    await post('/api/site-window/' + site, { view: 'home' });
    await waitForState(site, 'signedIn');
    if (site === 'douyin') {
      const launches = calls.filter(([name]) => name === 'site-window').length;
      douyinMetaHtml = { title: '海岸日出' };
      const [feed, meta] = await Promise.all([
        siteSessions.accountHomes.douyin.fetchPage(),
        siteSessions.metadataProviders.douyin('7356906132482428172'),
      ]);
      douyinMetaHtml = null;
      assert(feed.items.length === 1 && feed.items[0].id === 'douyin:7356906132482428172',
        'Douyin account homepage returns distinct native video cards');
      assert(meta?.text === '海岸日出', 'metadata can share the active homepage connection');
      assert(calls.filter(([name]) => name === 'site-window').length === launches
        && [...openProfiles].some(profile => profile.endsWith('douyin')),
        'an already signed-in homepage stays open and concurrent metadata does not spawn a second browser');
    }
    accountControl = guest;
    await post('/api/site-window/' + site, { view: 'home' });
    await waitForState(site, 'signedOut');
    if (site === 'douyin') {
      let refused = false;
      try { await siteSessions.accountHomes.douyin.fetchPage(); } catch (error) { refused = error.code === 'login_required'; }
      assert(refused, 'signed-out Douyin cards are never sent as account recommendations');
      // When Douyin DOM selectors do not match, CDP sessionid cookies still detect login.
      accountControl = 'none';
      douyinCookies = [{ name: 'sessionid', value: 'abc123', domain: '.douyin.com', expires: -1 }];
      await post('/api/site-window/douyin', { view: 'home' });
      await waitForState('douyin', 'signedIn');
      douyinCookies = [{ name: 'ttwid', value: 'guest', domain: '.douyin.com', expires: -1 }];
      await post('/api/site-window/douyin', { view: 'home' });
      await waitForState('douyin', 'signedOut');
      douyinCookies = null;
    }
  }
  await siteSessions.close();
  const restarted = await createSiteSessions(siteSessionOptions);
  assert(restarted.snapshot().bilibili.state === 'idle' && restarted.snapshot().bilibili.lastCheck.signedIn === false,
    'the next service run restores only the last observation');
  accountControl = 'top-avatar';
  assert(!restarted.accountHomes.douyin.available(), 'the saved observation still predates login');
  const fresh = await restarted.accountHomes.douyin.fetchPage();
  assert(fresh.items.length === 1 && restarted.accountHomes.douyin.available(),
    'an explicit request rechecks an existing profile after the login window was closed before polling');
  // The daemon reads one douyin video's metadata from its hydration JSON (or
  // og:title) through the dedicated profile — no login window, no signatures.
  douyinMetaHtml = { title: '海岸日出 · 打卡' };
  const meta = await restarted.metadataProviders.douyin('7356906132482428172');
  assert(meta && meta.text === '海岸日出 · 打卡' && meta.handle === '',
    'douyin metadata falls back to the share page og:title');
  douyinMetaHtml = {
    universal: { __DEFAULT_SCOPE__: { video_detail_page: { awemeDetail: {
      awemeId: '7356906132482428172', desc: '海岸日出',
      author: { nickname: '旅行日记' }, video: { duration: 15234, width: 1080, height: 1920 },
      create_time: 1700000000,
    } } } },
  };
  const full = await restarted.metadataProviders.douyin('7356906132482428172');
  assert(full && full.text === '海岸日出' && full.handle === '旅行日记' && full.durationMs === 15234
    && full.aspect === 1080 / 1920 && full.createdAt.length > 0,
    'douyin metadata reads the hydration JSON with author, duration and aspect');
  await restarted.close();
  const lastLogin = (await loginStorage.get('siteLogin:douyin'))['siteLogin:douyin'];
  const locked = await createSiteSessions({ ...siteSessionOptions, async removeProfile() {
    throw Object.assign(new Error('profile locked'), { code: 'EPERM' });
  } });
  let deletionFailed = false;
  try { await locked.logout('douyin'); } catch (error) { deletionFailed = error.cause?.code === 'EPERM'; }
  assert(deletionFailed && locked.snapshot().douyin.lastCheck === lastLogin,
    'failed profile deletion reports failure and keeps the recorded login');
  await locked.close();
  const cookie = await post('/api/x/cookie', { text: 'auth_token=aaa; ct0=bbb' });
  assert(cookie.status === 200 && cookie.json.accepted === 2, 'cookie import returns the count');
  assert(calls.some(([name, text]) => name === 'cookie' && text.includes('auth_token=aaa')), 'cookie text reaches the action');
  assert((await post('/api/x/test')).json.ok, 'connectivity test succeeds');
  assert((await post('/api/x/direct')).json.engine === 'direct', 'switching engines returns the state');
  assert((await post('/api/shutdown')).json.ok, 'the shutdown route acknowledges the stop request');
  assert(calls.some(([name]) => name === 'shutdown'), 'the shutdown action is called');
  assert((await post('/api/x/cookie', { text: '   ' })).status === 400, 'an empty cookie text is rejected');
  assert((await jsonRequest({ port, path: '/api/nope' })).status === 404, 'unknown routes are 404');
}

// ---------------------------------------------------------------------------
// 3. Console request guards
// ---------------------------------------------------------------------------

{
  const badHost = await rawRequest({ port, path: '/api/state', headers: { Host: 'evil.example' } });
  assert(badHost.status === 403, 'a non-loopback Host is refused');

  const badOrigin = await rawRequest({
    port,
    path: '/api/reconnect',
    method: 'POST',
    headers: { Host: `127.0.0.1:${port}`, Origin: 'https://evil.example', 'Content-Type': 'application/json' },
    body: '{}',
  });
  assert(badOrigin.status === 403, 'a cross-site Origin is refused for writes');

  const noType = await rawRequest({
    port,
    path: '/api/reconnect',
    method: 'POST',
    headers: { Host: `127.0.0.1:${port}` },
    body: '{}',
  });
  assert(noType.status === 415, 'writes require a JSON content type');

  const badJson = await rawRequest({
    port,
    path: '/api/reconnect',
    method: 'POST',
    headers: { Host: `127.0.0.1:${port}`, 'Content-Type': 'application/json' },
    body: '{',
  });
  assert(badJson.status === 400, 'malformed JSON is rejected');

  const huge = await rawRequest({
    port,
    path: '/api/x/cookie',
    method: 'POST',
    headers: { Host: `127.0.0.1:${port}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: 'x'.repeat(70 * 1024) }),
  });
  assert(huge.status === 413, 'oversized bodies are refused');
}

{
  // A non-loopback bind is refused outright.
  let rejected = false;
  try {
    await startAdminServer({
      config: { adminHttp: { host: '0.0.0.0', port: 0 } },
      port: 0,
      host: '0.0.0.0',
      dataDir,
    });
  } catch {
    rejected = true;
  }
  assert(rejected, 'the console refuses to bind a public interface');
}

await admin.close();

// ---------------------------------------------------------------------------
// 3b. Local config model: clamping, whitelist, redaction, reset
// ---------------------------------------------------------------------------

{
  const base = normalizeConfig({
    serverUrl: 'https://a.test/',
    account: { username: 'u', password: 'p' },
    computerToken: 'x'.repeat(20),
  });
  assert(base.serverUrl === 'https://a.test', 'normalize trims trailing slashes');
  assert(base.x.rateLimitCooldownMs === 180_000 && base.x.shellTtlMs === 21_600_000, 'new engine defaults exist');
  assert(base.computer.pollMs === 4_000 && base.computer.retryMs === 10_000, 'computer polling defaults exist');
  assert(CONFIG_LIMITS['x.maxConcurrent'][1] === 4, 'the limits table is exported for the console');

  const clamped = normalizeConfig({
    x: { maxConcurrent: 99, minIntervalMs: -5, browserIdleMs: 1_000, rateLimitCooldownMs: 1 },
    log: { keepDays: 0 },
    computer: { pollMs: 1 },
  });
  assert(clamped.x.maxConcurrent === 4 && clamped.x.minIntervalMs === 0, 'out-of-range values are clamped to the bounds');
  assert(clamped.x.browserIdleMs === 60_000 && clamped.x.rateLimitCooldownMs === 30_000, 'lower bounds are enforced');
  assert(clamped.log.keepDays === 1 && clamped.computer.pollMs === 2_000, 'the log window and poll floor are enforced');

  const patched = applyConfigPatch(base, {
    x: { maxConcurrent: 3, mode: 'direct' },
    log: { level: 'debug' },
    account: { username: 'evil' },
    computerToken: 'evil',
    serverUrl: 'https://evil.test',
  });
  assert(patched.x.maxConcurrent === 3 && patched.x.mode === 'direct' && patched.log.level === 'debug', 'whitelisted edits apply');
  assert(patched.account.username === 'u' && patched.computerToken === 'x'.repeat(20), 'credentials are not editable');
  assert(patched.serverUrl === 'https://a.test', 'the site is not editable from the console');
  assert(applyConfigPatch(base, { x: { mode: 'nope' } }).x.mode === 'auto', 'an unknown enum value is ignored');
  assert(applyConfigPatch(base, { x: { requestTimeoutMs: 'abc' } }).x.requestTimeoutMs === 20_000, 'a non-numeric edit leaves the value alone');
  assert(applyConfigPatch(base, { log: { level: 'verbose' } }).log.level === 'info', 'an invalid log level is ignored');

  let badProxy = null;
  try {
    applyConfigPatch(base, { proxy: { url: 'ftp://proxy' } });
  } catch (error) {
    badProxy = error;
  }
  assert(badProxy && badProxy.status === 400, 'an invalid proxy URL is rejected with 400');
  assert(applyConfigPatch(base, { proxy: { url: 'socks5://127.0.0.1:1080' } }).proxy.url === 'socks5://127.0.0.1:1080', 'socks5 proxies are accepted');

  const moved = restartRequiredFields({ ...base, adminHttp: { ...base.adminHttp, port: 5000 } }, base);
  assert(moved.length === 1 && moved[0] === 'adminHttp.port', 'only the console port needs a restart');
  assert(restartRequiredFields(base, base).length === 0, 'an unchanged config needs no restart');
  assert(restartRequiredFields({ ...base, log: { ...base.log, level: 'debug' } }, base).length === 0, 'a log level change is hot');

  const redacted = redactConfigForAdmin(base);
  assert(redacted.account.password === undefined && redacted.computerToken === undefined, 'redaction drops both secrets');
  assert(redacted.account.hasPassword === true && redacted.hasComputerToken === true, 'redaction reports that they exist');

  const reset = resetConfigToDefaults({
    ...base,
    proxy: { url: 'http://127.0.0.1:7890', scope: 'all' },
    x: { ...base.x, maxConcurrent: 4, mode: 'browser' },
  });
  assert(reset.x.maxConcurrent === 2 && reset.x.mode === 'auto' && reset.log.level === 'info', 'reset restores the defaults');
  assert(reset.serverUrl === base.serverUrl && reset.account.username === 'u', 'reset keeps the site and account');
  assert(reset.computerToken === base.computerToken, 'reset keeps the computer token');
  assert(reset.proxy.url === 'http://127.0.0.1:7890' && reset.proxy.scope === 'x-only', 'reset keeps the proxy address but restores its scope');
}

// ---------------------------------------------------------------------------
// 3c. Hot-update hooks: gate, direct provider, hybrid router
// ---------------------------------------------------------------------------

{
  const gate = new Gate({ max: 1, minIntervalMs: 0 });
  let secondStarted = false;
  const first = gate.acquire();
  const second = gate.acquire().then(() => { secondStarted = true; });
  await delay(10);
  assert(!secondStarted, 'the gate holds a second request at max=1');
  gate.update({ max: 2, minIntervalMs: 0 });
  assert(gate.max === 2, 'the gate accepts a raised concurrency');
  await Promise.all([first, second]);
  assert(secondStarted, 'raising the limit releases the queued request');
  gate.release();
  gate.release();
  assert(gate.active === 0, 'releasing returns the gate to idle');
}

{
  const config = { x: { ...DEFAULT_CONFIG.x }, proxy: { ...DEFAULT_CONFIG.proxy } };
  const provider = new XDirectProvider({ config, logger: null, cookies: null, transport: null });
  assert(provider.shellTtlMs() === 21_600_000, 'the shell cache reads the configured TTL');
  provider.updateConfig({ ...DEFAULT_CONFIG.x, maxConcurrent: 1, minIntervalMs: 500, shellTtlMs: 3_600_000 });
  assert(provider.gate.max === 1 && provider.gate.minIntervalMs === 500, 'updateConfig applies to the gate');
  assert(provider.shellTtlMs() === 3_600_000, 'updateConfig applies to the shell cache');
}

{
  let browserClosed = 0;
  const hybrid = new HybridXProvider({
    config: { x: { mode: 'auto', probeIntervalMs: 60_000 } },
    logger: null,
    direct: { healthCheck: async () => ({ ok: true }) },
    browser: { close: async () => { browserClosed += 1; } },
    now: () => 0,
  });
  hybrid.degrade(new Error('blocked'), 'fetchRelated');
  assert(hybrid.state().engine === 'browser', 'a degradable error moves to the browser');
  assert(hybrid.probeTimer, 'the probe timer is armed while degraded');
  hybrid.updateConfig({ mode: 'direct', probeIntervalMs: 60_000 });
  await delay(0);
  assert(hybrid.state().engine === 'direct' && !hybrid.probeTimer, 'switching to direct clears the probe');
  assert(browserClosed === 1, 'switching to direct closes the browser');
  hybrid.updateConfig({ mode: 'browser', probeIntervalMs: 60_000 });
  assert(hybrid.state().engine === 'browser', 'switching to browser mode takes effect immediately');
  hybrid.updateConfig({ mode: 'auto', probeIntervalMs: 60_000 });
  assert(hybrid.state().engine === 'browser' && hybrid.probeTimer, 'returning to auto keeps the fallback and probes again');
  await hybrid.close();
  assert(!hybrid.probeTimer, 'close stops the probe timer');
}

// ---------------------------------------------------------------------------
// 4. Log writing, redaction and tailing
// ---------------------------------------------------------------------------

{
  const logDir = path.join(tmpRoot, 'logtest');
  fs.mkdirSync(logDir, { recursive: true });
  const logger = createLogger({ dataDir: logDir, level: 'debug', stdout: false });
  logger.info('登录信息', {
    auth_token: 'SECRET-AUTH-VALUE',
    note: 'ct0=SECRET-CT0-VALUE',
  });
  logger.close();
  await delay(80);

  const tail = readRecentLogs(logDir, { lines: 10 });
  assert(tail.lines.length === 1, 'the logger wrote one line');
  const text = tail.lines.join('\n');
  assert(!text.includes('SECRET-AUTH-VALUE'), 'the cookie value is redacted by key');
  assert(!text.includes('SECRET-CT0-VALUE'), 'the cookie value is redacted inside text');
  assert(text.includes('***'), 'redaction leaves a visible marker');

  const missing = readRecentLogs(path.join(tmpRoot, 'no-logs'), { lines: 10 });
  assert(missing.lines.length === 0 && missing.file === '', 'a missing log directory returns nothing');
}

{
  const logDir = path.join(tmpRoot, 'loglevel');
  fs.mkdirSync(logDir, { recursive: true });
  const logger = createLogger({ dataDir: logDir, level: 'debug', stdout: false });
  logger.setLevel('error');
  logger.info('dropped after the level change');
  logger.error('kept after the level change');
  logger.close();
  await delay(80);
  const tail = readRecentLogs(logDir, { lines: 10 });
  assert(tail.lines.length === 1 && tail.lines[0].includes('kept'), 'setLevel takes effect on the next line');
  assert(logger.level && typeof logger.setKeepDays === 'function', 'the running logger exposes both setters');

  const staleName = 'daemon-2000-01-01.log';
  const staleFile = path.join(logDir, 'logs', staleName);
  const pruner = createLogger({ dataDir: logDir, level: 'error', keepDays: 30, stdout: false });
  pruner.error('first line');
  await delay(40);
  fs.writeFileSync(staleFile, 'stale\n');
  const tenDaysAgo = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
  fs.utimesSync(staleFile, tenDaysAgo, tenDaysAgo);
  assert(fs.existsSync(staleFile), 'the stale log file is in place');
  pruner.setKeepDays(3);
  assert(!fs.existsSync(staleFile), 'setKeepDays prunes logs older than the new window');
  pruner.close();
}

// ---------------------------------------------------------------------------
// 5. Sleep / wake detection
// ---------------------------------------------------------------------------

{
  let intervalFn = null;
  const timers = {
    setInterval: (fn) => {
      intervalFn = fn;
      return { unref() {} };
    },
    clearInterval: () => {
      intervalFn = null;
    },
  };
  let clock = 1_000_000;
  const jumps = [];
  const watch = createClockWatch({
    now: () => clock,
    timers,
    intervalMs: 30_000,
    thresholdMs: 90_000,
    onJump: async (info) => jumps.push(info),
  });
  watch.start();
  assert(watch.running() && typeof intervalFn === 'function', 'the watch schedules its timer');

  clock += 30_000;
  assert((await watch.check()) === false, 'an ordinary tick is not a jump');
  clock += 31_000;
  assert((await watch.check()) === false, 'a slightly late tick is not a jump');

  clock += 10 * 60_000;
  assert((await watch.check()) === true, 'a long gap is detected as a jump');
  assert(jumps.length === 1 && jumps[0].driftMs === 600_000, 'the jump reports its drift');
  assert((await watch.check()) === false, 'the jump is handled once');

  clock -= 15 * 60_000;
  assert((await watch.check()) === true, 'a backward wall-clock jump is detected');
  assert(jumps.length === 2, 'both directions invoke the handler');

  watch.stop();
  assert(!watch.running(), 'stopping clears the timer');
}

// ---------------------------------------------------------------------------
// 6. Browser memory probe
// ---------------------------------------------------------------------------

{
  let spawns = 0;
  const probe = createMemoryProbe({
    platform: 'win32',
    execFileImpl: (command, args, options, callback) => {
      spawns += 1;
      assert(command === 'tasklist', 'the probe uses tasklist on Windows');
      assert(args.includes('/FO') && args.includes('CSV'), 'the probe asks for CSV output');
      callback(null, '"chrome.exe","4321","Console","1","123,456 K"\r\n');
    },
  });
  assert((await probe(4321)) === 121, 'the working set is converted to MB');
  assert((await probe(4321)) === 121 && spawns === 1, 'repeated probes reuse the cache');
  assert((await probe(0)) === 0, 'a missing pid costs nothing');

  const posix = createMemoryProbe({ platform: 'linux', execFileImpl: () => { throw new Error('must not spawn'); } });
  assert((await posix(4321)) === 0, 'non-Windows platforms report no memory');
}

// ---------------------------------------------------------------------------
// 7. Windows autostart task
// ---------------------------------------------------------------------------

{
  const vbs = buildLaunchScript({
    nodePath: 'C:\\Program Files\\nodejs\\node.exe',
    scriptPath: 'C:\\wt\\apps\\daemon\\bin\\wt-daemon.js',
    dataDir: 'C:\\Users\\me\\AppData\\Local\\WatchTogether\\daemon',
  });
  assert(vbs.includes('WScript.Quit code'), 'the launcher propagates the exit code for RestartOnFailure');
  assert(/shell\.Run\(command, 0, True\)/.test(vbs), 'the launcher hides the window and waits for node');
  assert(vbs.includes('start --data-dir'), 'the launcher starts the service command');

  const xml = buildTaskXml({ userId: 'DESKTOP\\me', vbsPath: 'C:\\wt\\launch.vbs' });
  assert(xml.includes('<LogonTrigger>'), 'the task triggers at logon');
  assert(xml.includes('<RestartOnFailure>') && xml.includes('<Count>3</Count>'), 'crashes restart the task');
  assert(xml.includes('<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>'), 'the task is not time-limited');
  assert(xml.includes('<DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>'), 'battery power does not block the start');
  assert(xml.includes('<StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>'), 'unplugging does not stop the task');
  assert(xml.includes('<LogonType>InteractiveToken</LogonType>'), 'the task runs in the user session');
  assert(xml.includes('<RunLevel>LeastPrivilege</RunLevel>'), 'the task needs no elevation');
  assert(xml.includes('wscript.exe'), 'the task uses the silent script host');
  assert(buildTaskXml({ userId: 'A&B', vbsPath: 'C:\\x.vbs' }).includes('A&amp;B'), 'task fields are XML-escaped');
}

{
  const serviceDir = path.join(tmpRoot, 'service');
  const commands = [];
  const exec = async (command, args) => {
    commands.push([command, ...args]);
    if (command === 'whoami') return { stdout: 'DESKTOP\\tester\r\n', stderr: '' };
    return { stdout: '', stderr: '' };
  };
  const fakeEnv = { APPDATA: path.join(tmpRoot, 'appdata') };
  const result = await installService({
    dataDir: serviceDir,
    nodePath: 'C:\\node.exe',
    scriptPath: 'C:\\wt-daemon.js',
    exec,
    platform: 'win32',
    env: fakeEnv,
    home: tmpRoot,
  });
  assert(result.task === TASK_NAME && result.mode === 'task', 'install reports the task name and mode');
  assert(fs.existsSync(result.vbsPath) && fs.existsSync(result.xmlPath), 'install writes the launcher and task file');
  assert(commands[0][0] === 'whoami', 'install resolves the current user first');
  const created = commands.find(([command, action]) => command === 'schtasks' && action === '/Create');
  assert(created && created.includes('/XML') && created.includes('/F'), 'install registers the task with schtasks');
  assert(created.includes(TASK_NAME), 'install registers under the fixed task name');

  const xmlBytes = fs.readFileSync(result.xmlPath);
  assert(xmlBytes[0] === 0xff && xmlBytes[1] === 0xfe, 'the task file is UTF-16LE with a BOM');
  assert(xmlBytes.toString('utf16le').includes('DESKTOP\\tester'), 'the task file names the current user');

  const removed = await uninstallService({ dataDir: serviceDir, exec, platform: 'win32', env: fakeEnv, home: tmpRoot });
  assert(removed.removed === true, 'uninstall deletes an installed task');
  assert(!fs.existsSync(result.vbsPath) && !fs.existsSync(result.xmlPath), 'uninstall removes the generated files');

  const missingExec = async () => {
    const error = new Error('schtasks failed');
    error.stderr = 'ERROR: The system cannot find the file specified.';
    throw error;
  };
  const missing = await uninstallService({ dataDir: serviceDir, exec: missingExec, platform: 'win32', env: fakeEnv, home: tmpRoot });
  assert(missing.removed === false, 'uninstalling a missing task is not an error');

  // A standard Windows account cannot create tasks; install falls back to the
  // Startup folder instead of failing.
  const deniedExec = async () => {
    const error = new Error('Command failed: schtasks /Create');
    error.stderr = '错误: 拒绝访问。';
    throw error;
  };
  const fallback = await installService({
    dataDir: serviceDir,
    nodePath: 'C:\\node.exe',
    scriptPath: 'C:\\wt-daemon.js',
    exec: deniedExec,
    platform: 'win32',
    env: fakeEnv,
    home: tmpRoot,
  });
  assert(fallback.mode === 'startup', 'access denied falls back to the Startup folder');
  assert(/管理员权限/.test(fallback.fallbackReason || ''), 'the fallback explains why');
  assert(fs.existsSync(fallback.vbsPath), 'the Startup folder launcher exists');
  assert(fallback.vbsPath.includes('Startup'), 'the launcher lives in the user Startup folder');

  const startupStatus = await serviceStatus({ platform: 'win32', exec: missingExec, env: fakeEnv, home: tmpRoot });
  assert(startupStatus.installed && startupStatus.mode === 'startup', 'status detects the Startup folder install');

  const startupRemoved = await uninstallService({ dataDir: serviceDir, exec: missingExec, platform: 'win32', env: fakeEnv, home: tmpRoot });
  assert(startupRemoved.removed === true, 'uninstall removes the Startup folder launcher');
  assert(!fs.existsSync(fallback.vbsPath), 'the Startup folder launcher is gone');

  // A real failure that is not an access denial must surface.
  let surfaced = false;
  try {
    await installService({
      dataDir: serviceDir,
      nodePath: 'C:\\node.exe',
      scriptPath: 'C:\\wt-daemon.js',
      exec: async () => { throw new Error('schtasks: invalid XML'); },
      platform: 'win32',
      env: fakeEnv,
      home: tmpRoot,
    });
  } catch (error) {
    surfaced = /invalid XML/.test(error.message);
  }
  assert(surfaced, 'other task errors are not hidden by the fallback');

  let unsupported = false;
  try {
    await installService({ dataDir: serviceDir, scriptPath: 'x', platform: 'linux' });
  } catch (error) {
    unsupported = /只支持 Windows/.test(error.message);
  }
  assert(unsupported, 'install refuses non-Windows platforms');

  const status = await serviceStatus({
    platform: 'win32',
    env: fakeEnv,
    home: tmpRoot,
    exec: async () => ({ stdout: 'TaskName: WatchTogetherDaemon\r\nStatus: Ready\r\n', stderr: '' }),
  });
  assert(status.installed && status.state === 'Ready', 'status reports the installed task state');

  const missingStatus = await serviceStatus({
    platform: 'win32',
    env: fakeEnv,
    home: tmpRoot,
    exec: async () => { throw new Error('not found'); },
  });
  assert(missingStatus.installed === false, 'status reports a missing task');
}

// ---------------------------------------------------------------------------
// 8. Non-interactive `wt-daemon init`
// ---------------------------------------------------------------------------

{
  const initDir = path.join(tmpRoot, 'init');
  const server = http.createServer((req, res) => {
    const send = (status, data) => {
      const body = JSON.stringify(data);
      res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
      res.end(body);
    };
    if (req.url === '/api/health') return send(200, { ok: true, transport: 'https-polling' });
    if (req.url === '/api/auth/admin-login' && req.method === 'POST') {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => {
        const parsed = JSON.parse(body || '{}');
        if (parsed.username !== 'admin' || parsed.password !== 'secret') {
          send(401, { error: 'bad credentials' });
          return;
        }
        send(200, { token: 't'.repeat(40), user: { username: 'admin', isComputer: true } });
      });
      return;
    }
    send(404, { error: 'not found' });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  const run = args => new Promise((resolve) => {
    execFile(process.execPath, [scriptPath, ...args], {
      cwd: root,
      timeout: 60_000,
      windowsHide: true,
    }, (error, stdout, stderr) => resolve({ code: error?.code ?? 0, stdout: String(stdout), stderr: String(stderr) }));
  });

  const result = await run([
    'init', '--json', '--server-url', base, '--username', 'admin', '--password', 'secret',
    '--no-login', '--no-service', '--data-dir', initDir,
  ]);
  await new Promise((resolve) => server.close(resolve));

  assert(result.code === 0, `init exits 0 (stderr: ${result.stderr.trim()})`);
  let report = null;
  try {
    report = JSON.parse(result.stdout);
  } catch {
    report = null;
  }
  assert(report && report.ok === true, 'init reports success as JSON only');
  assert(report.tokenStored === true, 'init validates and stores the computer token');
  assert(report.health?.ok === true, 'init pings the server');

  const saved = JSON.parse(fs.readFileSync(path.join(initDir, 'config.json'), 'utf8'));
  assert(saved.serverUrl === base, 'init writes the server URL');
  assert(saved.account.username === 'admin', 'init writes the account name');
  assert(saved.computerToken === 't'.repeat(40), 'init stores the issued token');

  const missing = await run(['init', '--json', '--data-dir', path.join(tmpRoot, 'init-missing')]);
  assert(missing.code !== 0, 'init fails without a server URL in non-interactive mode');
}

// ---------------------------------------------------------------------------
// 9. `wt-daemon stop` through the loopback console
// ---------------------------------------------------------------------------

{
  const stopDir = path.join(tmpRoot, 'stop');
  fs.mkdirSync(stopDir, { recursive: true });
  let shutdownHits = 0;
  const server = http.createServer((req, res) => {
    const send = (status, data) => {
      const body = JSON.stringify(data);
      res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
      res.end(body);
    };
    if (req.method === 'GET' && req.url === '/api/state') {
      return send(200, { dataDir: stopDir, computer: { online: true, rooms: [] }, admin: { port: 0 } });
    }
    if (req.method === 'POST' && req.url === '/api/shutdown') {
      shutdownHits += 1;
      req.resume();
      req.on('end', () => {
        // Acknowledge first, then disappear like the real daemon does.
        res.on('finish', () => {
          server.close();
          server.closeAllConnections?.();
        });
        send(200, { ok: true });
      });
      return;
    }
    send(404, { error: 'not found' });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  fs.writeFileSync(
    path.join(stopDir, 'config.json'),
    JSON.stringify({
      serverUrl: 'https://example.test',
      adminHttp: { enabled: true, host: '127.0.0.1', port },
    }),
  );

  const run = args => new Promise((resolve) => {
    execFile(process.execPath, [scriptPath, ...args], {
      cwd: root,
      timeout: 60_000,
      windowsHide: true,
    }, (error, stdout, stderr) => resolve({ code: error?.code ?? 0, stdout: String(stdout), stderr: String(stderr) }));
  });

  const result = await run(['stop', '--json', '--data-dir', stopDir]);
  assert(result.code === 0, `stop exits 0 (stderr: ${result.stderr.trim()})`);
  assert(shutdownHits === 1, 'stop posts to the console shutdown route');

  let report = null;
  try {
    report = JSON.parse(result.stdout);
  } catch {
    report = null;
  }
  assert(report && report.stopped === true && report.running === false, 'stop reports the stopped instance as JSON');
}

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------

fs.rmSync(tmpRoot, { recursive: true, force: true });
console.log(`daemon-admin-check: ${passed} assertions passed`);
