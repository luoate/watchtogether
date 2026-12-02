// Direct X engine: no browser process.
//
// Fetches x.com's app shell over plain HTTPS, reproduces the
// x-client-transaction-id signature, discovers the current GraphQL operation
// ids in X's own bundles, and calls the same four operations the extension's
// content script uses. Any failure that a real browser could plausibly fix is
// surfaced as a degradable XError so the hybrid router can switch engines.

import { XError } from './x-errors.js';
import {
  BEARER,
  CDN,
  FEATURE_DEFAULTS,
  OPS,
  chunkUrls,
  createSigner,
  featureValueFromShell,
  findOpInSource,
  ondemandHash,
  parseShellMaterial,
  parseTimeline,
  toItem,
} from './x-sign.js';

const SHELL_TTL_MS = 6 * 60 * 60 * 1000;
const SHELL_TIMEOUT_MS = 15_000;
const ASSET_TIMEOUT_MS = 8_000;
const OP_SCAN_BUDGET_MS = 6_000;
const OP_FALLBACK_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;
const OP_STORAGE_PREFIX = 'wtOp:';
const MAX_CHUNK_SCAN = 12;

export function createOpStore(localStore) {
  return {
    async read(name) {
      const key = OP_STORAGE_PREFIX + name;
      const stored = await localStore.get(key);
      const entry = stored?.[key];
      if (!entry || !/^[\w-]+$/.test(String(entry.id || ''))) return null;
      if (Date.now() - Number(entry.at || 0) > OP_FALLBACK_MAX_AGE_MS) return null;
      return entry;
    },
    async write(name, op) {
      const key = OP_STORAGE_PREFIX + name;
      await localStore.set({
        [key]: {
          id: op.id,
          features: Array.isArray(op.features) ? op.features.slice(0, 100) : null,
          at: Date.now(),
        },
      });
    },
  };
}

// Limits how many requests reach X at once and how quickly they start. The
// extension is serial per room; the daemon can serve several rooms, so the
// limit lives here, below all of them.
export class Gate {
  constructor({ max = 2, minIntervalMs = 250 } = {}) {
    this.max = Math.max(1, max);
    this.minIntervalMs = Math.max(0, minIntervalMs);
    this.active = 0;
    this.waiters = [];
    this.lastStart = 0;
    this.startChain = Promise.resolve();
  }

  // The console can raise the concurrency while requests are queued. Every
  // waiting acquire re-checks the limit, so waking them all is safe: whoever
  // still does not fit simply queues again.
  update({ max = this.max, minIntervalMs = this.minIntervalMs } = {}) {
    const nextMax = Math.max(1, Math.floor(Number(max) || this.max));
    const nextInterval = Math.max(0, Number(minIntervalMs) || 0);
    this.max = nextMax;
    this.minIntervalMs = nextInterval;
    for (const wake of this.waiters.splice(0)) wake();
  }

  async acquire() {
    while (this.active >= this.max) {
      await new Promise((resolve) => this.waiters.push(resolve));
    }
    this.active += 1;
    const start = this.startChain.then(async () => {
      const wait = this.minIntervalMs - (Date.now() - this.lastStart);
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
      this.lastStart = Date.now();
    });
    this.startChain = start.catch(() => {});
    await start;
  }

  release() {
    this.active = Math.max(0, this.active - 1);
    this.waiters.shift()?.();
  }

  async run(task) {
    await this.acquire();
    try {
      return await task();
    } finally {
      this.release();
    }
  }
}

function looksBlocked(response) {
  const server = String(response.headers?.server || '').toLowerCase();
  const mitigated = String(response.headers?.['cf-mitigated'] || '').toLowerCase();
  if (mitigated) return true;
  if ((response.status === 403 || response.status === 503) && server.includes('cloudflare')) return true;
  return /Just a moment|_cf_chl_opt|cf-chl-|Attention Required|Enable JavaScript and cookies to continue/i
    .test(String(response.body || '').slice(0, 6000));
}

function parseRateLimitReset(response, fallbackMs = 3 * 60 * 1000) {
  const reset = Number(response.headers?.['x-rate-limit-reset']);
  if (Number.isFinite(reset) && reset > 0) return reset * 1000;
  return Date.now() + fallbackMs;
}

function authMessage(message) {
  return /not logged in|could not authenticate|unauthorized|authentication required|account suspended/i
    .test(String(message || ''));
}

export class XDirectProvider {
  constructor({
    config,
    logger,
    cookies,
    transport,
    opStore = null,
    now = Date.now,
  }) {
    this.config = config;
    this.x = config.x;
    this.logger = logger;
    this.cookies = cookies;
    this.transport = transport;
    this.opStore = opStore;
    this.now = now;
    this.gate = new Gate({ max: this.x.maxConcurrent, minIntervalMs: this.x.minIntervalMs });
    this.shell = null;
    this.shellAt = 0;
    this.shellPromise = null;
    this.signer = null;
    this.signerAt = 0;
    this.signerPromise = null;
    this.opCache = new Map();
    this.chunkCache = new Map();
    // Screen name → user id. A user id never changes, so it is kept for the
    // life of the process.
    this.userIdCache = new Map();
    this.rateLimitedUntil = 0;
    this.authExpiredAt = 0;
    this.lastError = '';
  }

  // The local console edits x.* while requests may be in flight. Everything in
  // this provider reads this.x at call time except the gate, which caches its
  // limits for the waiters already queued.
  updateConfig(nextX = this.config.x) {
    this.x = nextX;
    this.gate.update({ max: nextX.maxConcurrent, minIntervalMs: nextX.minIntervalMs });
  }

  shellTtlMs() {
    return Number(this.x.shellTtlMs) || SHELL_TTL_MS;
  }

  engineState() {
    return {
      engine: 'direct',
      shellAt: this.shellAt,
      rateLimitedUntil: this.rateLimitedUntil,
      authExpiredAt: this.authExpiredAt,
      lastError: this.lastError,
    };
  }

  // Called after sleep/wake: the cached app shell and signer belong to the
  // previous network session and may have expired.
  invalidateShell() {
    this.shell = null;
    this.shellAt = 0;
    this.shellPromise = null;
    this.signer = null;
    this.signerAt = 0;
    this.signerPromise = null;
    this.chunkCache.clear();
  }

  proxyFor(url) {
    const { url: proxyUrl, scope } = this.config.proxy;
    if (!proxyUrl) return '';
    if (scope === 'all') return proxyUrl;
    const host = url instanceof URL ? url.hostname : new URL(url).hostname;
    return /(^|\.)(x\.com|twitter\.com|twimg\.com)$/i.test(host) ? proxyUrl : '';
  }

  headersFor(url, { kind = 'api', method = 'GET', extra = {} } = {}) {
    const headers = {
      'user-agent': this.x.userAgent,
      'accept-language': 'en-US,en;q=0.9',
      'sec-ch-ua': '"Chromium";v="131", "Not_A Brand";v="24"',
      'sec-ch-ua-mobile': '?0',
      'sec-ch-ua-platform': '"Windows"',
      'accept-encoding': 'gzip, deflate, br',
    };
    const cookie = this.cookies.headerFor(url);
    if (cookie) headers.cookie = cookie;
    if (kind === 'html') {
      headers.accept = 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8';
      headers['sec-fetch-dest'] = 'document';
      headers['sec-fetch-mode'] = 'navigate';
      headers['sec-fetch-site'] = 'none';
      headers['upgrade-insecure-requests'] = '1';
    } else if (kind === 'asset') {
      headers.accept = '*/*';
      headers['sec-fetch-dest'] = 'script';
      headers['sec-fetch-mode'] = 'no-cors';
      headers['sec-fetch-site'] = 'cross-site';
      headers.referer = 'https://x.com/';
    } else {
      headers.accept = '*/*';
      headers['sec-fetch-dest'] = 'empty';
      headers['sec-fetch-mode'] = 'cors';
      headers['sec-fetch-site'] = 'same-origin';
      headers.referer = 'https://x.com/home';
      headers['x-twitter-active-user'] = 'yes';
      headers['x-twitter-client-language'] = 'en';
      if (String(method).toUpperCase() !== 'GET') headers.origin = 'https://x.com';
    }
    return { ...headers, ...extra };
  }

  async request(urlString, {
    method = 'GET',
    kind = 'api',
    headers = {},
    body,
    timeoutMs = this.x.requestTimeoutMs,
    maxRedirects = 3,
  } = {}) {
    if (this.rateLimitedUntil > this.now()) {
      throw new XError('rate_limited', 'X 触发限流，正在冷却中', { retryAt: this.rateLimitedUntil });
    }
    let current = urlString instanceof URL ? urlString : new URL(urlString);
    let currentMethod = String(method || 'GET').toUpperCase();
    let currentBody = body;

    for (let hop = 0; hop <= maxRedirects; hop += 1) {
      const response = await this.gate.run(() => this.transport.request(current, {
        method: currentMethod,
        headers: this.headersFor(current, { kind, method: currentMethod, extra: headers }),
        body: currentMethod === 'GET' ? undefined : currentBody,
        timeoutMs,
        proxyUrl: this.proxyFor(current),
      }));

      this.cookies.applySetCookie(response.headers?.['set-cookie'], current);
      this.logger?.debug('x http', {
        host: current.host,
        path: current.pathname,
        status: response.status,
        ms: 0,
      });

      if (response.status === 429) {
        this.rateLimitedUntil = parseRateLimitReset(response, this.x.rateLimitCooldownMs);
        throw new XError('rate_limited', 'X 触发限流，请稍后再试', { retryAt: this.rateLimitedUntil });
      }
      if (response.status === 401) {
        this.authExpiredAt = this.now();
        throw new XError('auth_expired', 'X 登录态已失效，请更新 Cookie', { status: 401 });
      }
      if (looksBlocked(response)) {
        this.logger?.warn('x request blocked before reaching the API', {
          status: response.status,
          path: current.pathname,
        });
        throw new XError('x_blocked', 'X 拒绝了本次请求（疑似风控/Cloudflare）', { status: response.status });
      }
      if ([301, 302, 303, 307, 308].includes(response.status) && response.headers?.location) {
        const next = new URL(response.headers.location, current);
        if (response.status === 303
          || ((response.status === 301 || response.status === 302) && currentMethod === 'POST')) {
          currentMethod = 'GET';
          currentBody = undefined;
        }
        current = next;
        continue;
      }
      return { ...response, url: current.toString() };
    }
    throw new XError('too_many_redirects', 'x.com 重定向次数过多');
  }

  async setShell(force = false) {
    if (!force && this.shell && this.now() - this.shellAt < this.shellTtlMs()) return this.shell;
    if (!force && this.shellPromise) return this.shellPromise;
    this.shellPromise = (async () => {
      let firstError = null;
      for (const url of ['https://x.com/home', 'https://x.com/i/jf/']) {
        try {
          const response = await this.request(url, { kind: 'html', timeoutMs: SHELL_TIMEOUT_MS });
          if (!response.ok) {
            firstError = firstError || new XError('shell_unavailable', `x.com 页面返回 HTTP ${response.status}`);
            continue;
          }
          const material = parseShellMaterial(response.body);
          // The logged-out root page carries the meta/svg markers but not the
          // client bundles; it cannot sign or discover operations.
          if (!ondemandHash(response.body) || !chunkUrls(response.body).main) {
            firstError = firstError || new XError('shell_parse_failed', 'x.com 页面缺少签名或客户端脚本');
            continue;
          }
          this.shell = material;
          this.shellAt = this.now();
          this.logger?.debug('x shell refreshed', { bytes: response.body.length });
          return this.shell;
        } catch (error) {
          firstError = firstError || error;
          // A block will not be fixed by the alternate shell URL.
          if (error?.code === 'x_blocked' || error?.code === 'rate_limited') throw error;
        }
      }
      throw firstError || new XError('shell_unavailable', '无法读取 x.com 页面数据');
    })();
    this.shellPromise.catch(() => { this.shellPromise = null; });
    const result = await this.shellPromise;
    this.shellPromise = null;
    return result;
  }

  async setSigner(force = false) {
    if (!force && this.signer && this.now() - this.signerAt < this.shellTtlMs()) return this.signer;
    if (!force && this.signerPromise) return this.signerPromise;
    this.signerPromise = (async () => {
      const shell = await this.setShell(force);
      const hash = ondemandHash(shell.html);
      if (!hash) throw new XError('shell_parse_failed', '找不到 X 的签名脚本（ondemand.s）');
      const response = await this.request(`${CDN}ondemand.s.${hash}a.js`, {
        kind: 'asset',
        timeoutMs: ASSET_TIMEOUT_MS,
      });
      if (!response.ok) {
        throw new XError('shell_parse_failed', `无法下载 X 签名脚本（HTTP ${response.status}）`);
      }
      const signer = createSigner({ html: shell.html, onDemandSource: response.body });
      this.signer = signer;
      this.signerAt = this.now();
      return signer;
    })();
    this.signerPromise.catch(() => { this.signerPromise = null; });
    const result = await this.signerPromise;
    this.signerPromise = null;
    return result;
  }

  fetchChunk(url) {
    if (!this.chunkCache.has(url)) {
      const promise = this.request(url, { kind: 'asset', timeoutMs: ASSET_TIMEOUT_MS })
        .then((response) => (response.ok ? response.body : ''))
        .catch(() => '');
      this.chunkCache.set(url, promise);
    }
    return this.chunkCache.get(url);
  }

  async resolveOp(name, force = false) {
    if (!force && this.opCache.has(name)) return this.opCache.get(name);
    const known = OPS[name];
    if (!known) throw new XError('op_missing', `未知的 X 操作：${name}`);
    let op = { ...known, features: known.features ? [...known.features] : null };
    let liveId = '';
    try {
      const shell = await this.setShell(force);
      const urls = chunkUrls(shell.html);
      const main = urls[known.chunk] || urls.main;
      const candidates = [];
      if (main) candidates.push(main);
      for (const [chunkName, url] of Object.entries(urls)) {
        if (url !== main && /Search|Timeline|Explore|Tweet|Media/i.test(chunkName)) candidates.push(url);
      }
      const deadline = this.now() + OP_SCAN_BUDGET_MS;
      for (const url of [...new Set(candidates)]) {
        if (this.now() > deadline) break;
        const found = findOpInSource(await this.fetchChunk(url), name);
        if (found) {
          op = { ...op, id: found.id, method: found.method };
          if (found.features?.length) op.features = found.features;
          liveId = found.id;
          break;
        }
      }
      if (!op.id) {
        const rest = [...new Set(Object.values(urls))]
          .filter((url) => !candidates.includes(url))
          .slice(0, MAX_CHUNK_SCAN);
        for (const url of rest) {
          if (this.now() > deadline) break;
          const found = findOpInSource(await this.fetchChunk(url), name);
          if (found) {
            op = { ...op, id: found.id, method: found.method };
            if (found.features?.length) op.features = found.features;
            liveId = found.id;
            break;
          }
        }
      }
      if (liveId && this.opStore) await this.opStore.write(name, op);
    } catch (error) {
      if (error?.code === 'x_blocked' || error?.code === 'shell_parse_failed') throw error;
      this.logger?.debug('x op discovery failed', { name, message: error?.message });
    }

    if (!op.id && this.opStore) {
      const stored = await this.opStore.read(name);
      if (stored) {
        op = {
          ...op,
          id: stored.id,
          features: Array.isArray(stored.features) && stored.features.length ? stored.features : op.features,
        };
      }
    }
    if (!op.id && !force) return this.resolveOp(name, true);
    if (op.id) this.opCache.set(name, op);
    else this.opCache.delete(name);
    return op;
  }

  async featureObject(names, extra) {
    if (!names) return null;
    let html = '';
    try {
      html = (await this.setShell()).html;
    } catch {
      // Defaults below are enough to keep a request alive.
    }
    const out = {};
    for (const name of names) {
      const live = html ? featureValueFromShell(html, name) : undefined;
      out[name] = live ?? FEATURE_DEFAULTS[name] ?? false;
    }
    return Object.assign(out, extra);
  }

  async gql(name, variables, opts = {}) {
    const attempt = opts.attempt || 0;
    const op = await this.resolveOp(name, attempt > 0);
    if (!op.id) {
      throw new XError('op_missing', `X 的页面脚本里没有找到 ${name} 接口，可能改版了`);
    }
    const signer = await this.setSigner(attempt > 0);
    const path = `/i/api/graphql/${op.id}/${name}`;
    const features = op.features ? await this.featureObject(op.features, opts.extraFeatures) : null;

    let url = `https://x.com${path}`;
    let body;
    if (op.method === 'GET') {
      const query = new URLSearchParams({ variables: JSON.stringify(variables) });
      if (features) query.set('features', JSON.stringify(features));
      url += `?${query.toString().replace(/\+/g, '%20')}`;
    } else {
      body = JSON.stringify({ variables, queryId: op.id, ...(features ? { features } : {}) });
    }

    const headers = {
      authorization: `Bearer ${BEARER}`,
      'x-client-transaction-id': await signer.sign(op.method, path),
    };
    if (op.method === 'POST') headers['content-type'] = 'application/json';
    const csrf = this.cookies.get('ct0');
    if (csrf) {
      headers['x-csrf-token'] = csrf;
      headers['x-twitter-auth-type'] = 'OAuth2Session';
    }

    const response = await this.request(url, {
      method: op.method,
      headers,
      body,
      kind: 'api',
      timeoutMs: this.x.requestTimeoutMs,
    });
    let json = null;
    try {
      json = response.body ? JSON.parse(response.body) : null;
    } catch {
      json = null;
    }

    if (!response.ok && !json?.data) {
      if ((response.status === 404 || response.status === 400) && attempt < 1) {
        return this.gql(name, variables, { ...opts, attempt: attempt + 1 });
      }
      const message = json?.errors?.map((error) => error.message).join('; ') || response.body.slice(0, 300);
      if (response.status === 401 || authMessage(message)) {
        this.authExpiredAt = this.now();
        throw new XError('auth_expired', 'X 登录态已失效，请更新 Cookie', { status: response.status });
      }
      if (response.status === 429) {
        this.rateLimitedUntil = parseRateLimitReset(response, this.x.rateLimitCooldownMs);
        throw new XError('rate_limited', 'X 触发限流，请稍后再试', { retryAt: this.rateLimitedUntil });
      }
      throw new XError('x_http', message || `X 返回 HTTP ${response.status}`, { status: response.status });
    }

    const missing = json?.errors?.flatMap((error) => {
      const match = /features cannot be null:\s*(.+)$/i.exec(error.message || '');
      return match ? match[1].split(',').map((item) => item.trim()).filter(Boolean) : [];
    });
    if (missing?.length && attempt < 2) {
      const extraFeatures = { ...opts.extraFeatures };
      for (const feature of missing) extraFeatures[feature] = FEATURE_DEFAULTS[feature] ?? false;
      return this.gql(name, variables, { ...opts, attempt: attempt + 1, extraFeatures });
    }
    if (json?.errors?.length && !json.data) {
      const message = json.errors.map((error) => error.message).join('; ');
      if (authMessage(message)) {
        this.authExpiredAt = this.now();
        throw new XError('auth_expired', 'X 登录态已失效，请更新 Cookie', { status: response.status });
      }
      throw new XError('x_http', message, { status: response.status });
    }
    return json;
  }

  async fetchRelated({ seedId, seedHandle = '', cursor = '' } = {}) {
    const variables = {
      pinned_tweet_id: String(seedId),
      page_name: String(seedHandle || ''),
      includePromotedContent: false,
    };
    if (cursor) variables.cursor = String(cursor);
    return parseTimeline(await this.gql('ImmersiveMedia', variables));
  }

  async searchVideos({ query, cursor = '', product = 'Top' } = {}) {
    const text = String(query || '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 500);
    if (!text) throw new XError('bad_query', '搜索内容为空');
    const rawQuery = /(^|\s)filter:videos(\s|$)/i.test(text) ? text : `${text} filter:videos`;
    const variables = {
      rawQuery,
      count: 20,
      querySource: 'typed_query',
      product: product === 'Latest' ? 'Latest' : 'Top',
    };
    if (cursor) variables.cursor = String(cursor);
    return parseTimeline(await this.gql('SearchTimeline', variables));
  }

  async resolveUserId(handle) {
    const screenName = String(handle || '').replace(/[^A-Za-z0-9_]/g, '').slice(0, 30);
    if (!screenName) throw new XError('bad_handle', '作者名为空');
    const cached = this.userIdCache.get(screenName.toLowerCase());
    if (cached) return cached;

    const json = await this.gql('UserByScreenName', { screen_name: screenName });
    const result = json?.data?.user?.result || {};
    const id = String(result.rest_id || result.legacy?.id_str || '');
    if (!/^\d{1,25}$/.test(id)) {
      throw new XError('user_not_found', `找不到作者 @${screenName}`);
    }
    this.userIdCache.set(screenName.toLowerCase(), id);
    return id;
  }

  async userMedia({ handle, cursor = '' } = {}) {
    const screenName = String(handle || '').replace(/[^A-Za-z0-9_]/g, '').slice(0, 30);
    if (!screenName) throw new XError('bad_handle', '作者名为空');

    let userId = '';
    try {
      userId = await this.resolveUserId(screenName);
    } catch (error) {
      // A refused or changed lookup is not fatal: the search path still lists
      // the author's videos, newest first, exactly as the extension does.
      if (error?.code === 'auth_expired' || error?.code === 'rate_limited') throw error;
      this.logger?.debug('user id lookup failed, falling back to search', {
        handle: screenName,
        code: error?.code,
      });
    }

    if (userId) {
      const variables = { userId, count: 20, includePromotedContent: false };
      if (cursor) variables.cursor = String(cursor);
      try {
        return parseTimeline(await this.gql('UserMedia', variables));
      } catch (error) {
        if (error?.code === 'auth_expired' || error?.code === 'rate_limited') throw error;
        this.logger?.debug('UserMedia refused, falling back to search', {
          handle: screenName,
          code: error?.code,
        });
      }
    }

    return this.searchVideos({ query: `from:${screenName} filter:videos`, cursor, product: 'Latest' });
  }

  async fetchTweet({ tweetId } = {}) {
    const id = String(tweetId || '');
    if (!/^\d{5,25}$/.test(id)) throw new XError('bad_tweet_id', '推文 ID 无效');
    let item = null;
    let primaryError = null;
    try {
      item = toItem(await this.gql('TweetResultByRestId', {
        tweetId: id,
        withCommunity: false,
        includePromotedContent: false,
        withVoice: false,
      }));
    } catch (error) {
      primaryError = error;
      // A rate-limited GraphQL call is exactly the case yt-dlp covers with its
      // syndication fallback (twitter.py 429 → tweet-result): the public
      // endpoint has a separate budget and needs no session.
      if (error?.code !== 'rate_limited') throw error;
      this.logger?.info('X GraphQL 限流，回退公开 syndication 接口', { tweetId: id });
    }
    if (!item) {
      item = await this.syndicationFallback(id, primaryError);
    }
    return item;
  }

  // Public, cookie-less tweet-result endpoint. Googlebot's UA reliably receives
  // the JSON instead of the bot wall; thrown errors keep the primary reason.
  async syndicationFallback(id, primaryError) {
    try {
      const { resolveTweet } = await import('../../../packages/agent-core/src/syndication.js');
      const token = ((Number(id) / 1e15) * Math.PI).toString(36).replace(/(0+|\.)/g, '');
      const url = new URL('https://cdn.syndication.twimg.com/tweet-result');
      url.searchParams.set('id', id);
      url.searchParams.set('lang', 'en');
      url.searchParams.set('token', token);
      const response = await this.gate.run(() => this.transport.request(url, {
        method: 'GET',
        kind: 'html',
        headers: {
          'user-agent': 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
          accept: 'application/json',
          'accept-language': 'en-US,en;q=0.9',
        },
        timeoutMs: this.x.requestTimeoutMs,
        // The syndication host has its own policy; direct is right even when
        // x.com rides the proxy.
        proxyUrl: '',
      }));
      if (!response.ok) throw new Error(`syndication HTTP ${response.status}`);
      const data = await response.json?.() ?? JSON.parse(response.body || '{}');
      const media = Array.isArray(data?.mediaDetails)
        ? data.mediaDetails.find((entry) => entry?.video_info && Array.isArray(entry.video_info.variants))
        : null;
      if (!media) throw new Error('post has no video');
      const mp4s = media.video_info.variants
        .filter((variant) => variant?.content_type === 'video/mp4' && typeof variant.url === 'string'
          && /^https:\/\/video\.twimg\.com\//.test(variant.url))
        .sort((a, b) => (Number(b.bitrate) || 0) - (Number(a.bitrate) || 0));
      if (!mp4s.length) throw new Error('no MP4 variants');
      const original = media.original_info || {};
      return {
        id: String(data.id_str || id),
        screenName: String(data.user?.screen_name || ''),
        name: String(data.user?.name || ''),
        avatar: String(data.user?.profile_image_url_https || ''),
        text: String(data.text || data.full_text || ''),
        video: {
          url: mp4s[0].url,
          urls: mp4s.map((variant) => variant.url),
          variants: mp4s.map((variant) => ({
            url: variant.url,
            bitrate: Number(variant.bitrate) || 0,
            contentType: 'video/mp4',
          })),
          poster: String(media.media_url_https || ''),
          isGif: media.type === 'animated_gif',
          aspect: Array.isArray(original.width) || Array.isArray(original.height) ? null
            : (original.width && original.height ? [original.width, original.height] : null),
          durationMs: Number(media.video_info.duration_millis) || 0,
          shortUrl: '',
        },
        sensitive: Boolean(data.possibly_sensitive),
        favorited: false,
        bookmarked: false,
        likes: 0,
        views: null,
        createdAt: '',
      };
    } catch (error) {
      // Both paths failed: keep the primary reason visible (e.g. rate limit
      // with its retryAt) rather than a bare "no video".
      if (primaryError) throw primaryError;
      throw new XError('no_video', `这条推文没有可播放的视频（${String(error?.message || error).slice(0, 120)}）`);
    }
  }

  async setLike({ tweetId, liked = true } = {}) {
    const id = String(tweetId || '');
    if (!/^\d{5,25}$/.test(id)) throw new XError('bad_tweet_id', '推文 ID 无效');
    await this.gql(liked ? 'FavoriteTweet' : 'UnfavoriteTweet', { tweet_id: id });
    return { tweetId: id, liked: Boolean(liked) };
  }

  // A signed viewer query is the reliable check: x.com's legacy
  // account/settings.json endpoint now answers 403/HTML for the same session.
  async accountCheck() {
    const csrf = this.cookies.get('ct0');
    if (!csrf) throw new XError('auth_expired', '缺少 ct0，X 登录态不完整', { status: 401 });

    try {
      const json = await this.gql('Viewer', {});
      const result = json?.data?.viewer?.user_results?.result || json?.data?.viewer || {};
      const screenName = String(result?.core?.screen_name || result?.legacy?.screen_name || '');
      if (screenName) return { screenName, inconclusive: false };
      // A viewer result without a name still proves the session is accepted.
      if (result?.rest_id || result?.id) return { screenName: '', inconclusive: false };
    } catch (error) {
      if (error?.code === 'auth_expired' || error?.code === 'rate_limited') throw error;
      this.logger?.debug('viewer check failed', { code: error?.code, message: error?.message });
    }

    const response = await this.request(
      'https://x.com/i/api/1.1/account/settings.json?include_alt_text_compose=true&include_ext_alt_text=true',
      {
        kind: 'api',
        headers: {
          authorization: `Bearer ${BEARER}`,
          'x-csrf-token': csrf,
          'x-twitter-auth-type': 'OAuth2Session',
        },
      },
    );
    if (response.status === 401) {
      this.authExpiredAt = this.now();
      throw new XError('auth_expired', 'X 登录态已失效，请更新 Cookie', { status: 401 });
    }
    if (!response.ok) return { screenName: '', inconclusive: true };
    try {
      const json = JSON.parse(response.body);
      return { screenName: String(json?.screen_name || ''), inconclusive: false };
    } catch {
      return { screenName: '', inconclusive: true };
    }
  }

  async healthCheck({ freshShell = false } = {}) {
    const started = this.now();
    try {
      const shell = await this.setShell(freshShell);
      await this.setSigner(freshShell);
      let account = { screenName: '', inconclusive: false };
      if (this.cookies.hasLogin()) account = await this.accountCheck();
      return {
        ok: true,
        engine: 'direct',
        loggedIn: this.cookies.hasLogin(),
        screenName: account.screenName,
        authInconclusive: account.inconclusive,
        shellBytes: shell.html.length,
        checkedAt: this.now(),
        ms: this.now() - started,
      };
    } catch (error) {
      this.lastError = String(error?.message || error).slice(0, 300);
      return {
        ok: false,
        engine: 'direct',
        code: error?.code || 'unknown',
        reason: this.lastError,
        status: error?.status || 0,
        retryAt: error?.retryAt || 0,
        checkedAt: this.now(),
        ms: this.now() - started,
      };
    }
  }

  close() {
    try {
      this.transport.close();
    } catch {
      // Ignore.
    }
  }
}
