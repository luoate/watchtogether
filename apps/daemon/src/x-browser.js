// Headless-browser fallback engine.
//
// Only started when the direct engine reports a block or a page-structure
// failure. It reuses the existing xapi.js content script inside a real Edge or
// Chrome page, so TLS, HTTP/2 and X's own JavaScript all behave exactly as in a
// browser. The process is closed after an idle period to give the memory back.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { CdpBrowser, findBrowserPath } from './cdp-client.js';
import { DEFAULT_USER_AGENT, effectiveSiteProxy } from './config.js';
import { XError } from './x-errors.js';

const CALL_TIMEOUT_MS = 45_000;
const PAGE_READY_TIMEOUT_MS = 35_000;
const COOKIE_SYNC_MIN_MS = 60_000;

function defaultXapiPath() {
  // A packaged build ships xapi.js beside the bundle; the repository layout
  // keeps it in the daemon content directory. Check the sibling first so a copied dist folder
  // works without the rest of the checkout.
  const sibling = fileURLToPath(new URL('./xapi.js', import.meta.url));
  if (fs.existsSync(sibling)) return sibling;
  return fileURLToPath(new URL('../content/xapi.js', import.meta.url));
}

function mapBrowserError(error) {
  const message = String(error?.message || error || '浏览器解析失败');
  // xapi.js surfaces X's own wording from inside the page, so the auth and
  // rate-limit checks have to run before trusting a generic CDP error code.
  if (/not logged in|could not authenticate|unauthorized|登录状态|登录态|HTTP 401/i.test(message)) {
    return new XError('auth_expired', 'X 登录态已失效，请更新 Cookie', { cause: error });
  }
  if (/rate limit|HTTP 429/i.test(message)) {
    return new XError('rate_limited', 'X 触发限流，请稍后再试', { cause: error });
  }
  if (/timeout|超时/i.test(message)) {
    return new XError('browser_timeout', message, { cause: error });
  }
  if (error instanceof XError) return error;
  return new XError('browser_failed', message.slice(0, 400), { cause: error });
}

export class XBrowserProvider {
  constructor({
    config,
    logger,
    cookies,
    dataDir,
    now = Date.now,
  }) {
    this.config = config;
    this.logger = logger;
    this.cookies = cookies;
    this.dataDir = dataDir;
    this.now = now;
    this.browser = null;
    this.page = null;
    this.starting = null;
    this.idleTimer = null;
    this.idleMs = 0;
    this.lastCookieSyncAt = 0;
    this.engineLastError = '';
    this.xapiSource = '';
  }

  xapiPath() {
    return this.config.x.xapiPath || defaultXapiPath();
  }

  loadXapiSource() {
    if (this.xapiSource) return this.xapiSource;
    const file = this.xapiPath();
    try {
      this.xapiSource = fs.readFileSync(file, 'utf8');
    } catch (error) {
      throw new XError('browser_missing', `无法读取 xapi.js（${file}）：${error.message}`);
    }
    if (!this.xapiSource.includes('XRF_API')) {
      throw new XError('browser_missing', `xapi.js 内容不完整：${file}`);
    }
    return this.xapiSource;
  }

  proxyForBrowser() {
    return effectiveSiteProxy(this.config, 'x');
  }

  async ensure() {
    if (this.starting) return this.starting;
    const proxyUrl = this.proxyForBrowser();
    if (this.page && this.browser && !this.browser.closed && this.browserProxy === proxyUrl) {
      return { browser: this.browser, page: this.page };
    }
    this.starting = (async () => {
      if (this.browser) await this.close();
      const executablePath = findBrowserPath(this.config.x.browserPath);
      if (!executablePath) {
        throw new XError('browser_missing', '没有找到 Chrome/Edge，请在配置里填写 x.browserPath');
      }
      const browser = await CdpBrowser.launch({
        executablePath,
        headless: true,
        userDataDir: path.join(this.dataDir, 'browser-profile'),
        proxyUrl,
        timeoutMs: 25_000,
        logger: this.logger,
      });
      // The UA is derived from the real browser version, so client hints stay
      // consistent; only an explicit non-default setting replaces it.
      if (this.config.x.userAgent && this.config.x.userAgent !== DEFAULT_USER_AGENT) {
        browser.userAgent = this.config.x.userAgent;
      }
      try {
        await browser.setCookies(this.cookies.toCdpCookies());
        const page = await browser.openPage({ url: 'https://x.com/home' });
        await browser.waitFor(page, 'document.readyState === "complete"', PAGE_READY_TIMEOUT_MS);
        const source = this.loadXapiSource();
        const ready = await browser.evaluate(
          page,
          `${source}\n;typeof globalThis.XRF_API === "object"`,
          { timeoutMs: 40_000 },
        );
        if (!ready) throw new XError('browser_failed', 'x.com 页面没有加载出 XRF_API');
        this.browser = browser;
        this.browserProxy = proxyUrl;
        this.page = page;
        this.logger?.info('浏览器兜底引擎已启动', { executable: path.basename(executablePath) });
        return { browser, page };
      } catch (error) {
        await browser.close().catch(() => {});
        throw error;
      }
    })();
    try {
      return await this.starting;
    } finally {
      this.starting = null;
    }
  }

  touch() {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    const idle = Math.max(60_000, this.config.x.browserIdleMs);
    this.idleMs = idle;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      this.close().catch(() => {});
    }, idle);
    this.idleTimer.unref?.();
  }

  // Only the idle window is cached; browserPath and the proxy are read when
  // the next browser is launched.
  updateConfig(nextX = this.config.x) {
    if (this.idleTimer && nextX && Number(nextX.browserIdleMs) !== this.idleMs) {
      this.touch();
    }
  }

  async syncCookies(force = false) {
    if (!this.browser || !this.page) return 0;
    if (!force && this.now() - this.lastCookieSyncAt < COOKIE_SYNC_MIN_MS) return 0;
    try {
      const list = await this.browser.getCookies({ domains: ['x.com', 'twitter.com', 'twimg.com'] });
      const count = this.cookies.mergeCdpCookies(list);
      this.lastCookieSyncAt = this.now();
      return count;
    } catch {
      return 0;
    }
  }

  async callRaw(method, args, { timeoutMs = CALL_TIMEOUT_MS } = {}) {
    const argText = args.map((value) => JSON.stringify(value === undefined ? null : value)).join(', ');
    const expression = `(async () => {
      const api = globalThis.XRF_API;
      if (!api) throw new Error('XRF_API 未注入');
      const value = await api.${method}(${argText});
      return JSON.stringify(value === undefined ? null : value);
    })()`;
    let lastError = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const { browser, page } = await this.ensure();
        const raw = await browser.evaluate(page, expression, { awaitPromise: true, timeoutMs });
        this.touch();
        try {
          return JSON.parse(raw);
        } catch {
          throw new XError('browser_failed', '浏览器解析结果不是 JSON');
        }
      } catch (error) {
        lastError = error;
        const message = String(error?.message || '');
        const retryable = /XRF_API|未注入|browser_closed|browser_eval_failed|Target closed|Session closed|页面脚本/i
          .test(message);
        if (attempt === 0 && retryable) {
          await this.reset();
          continue;
        }
        break;
      }
    }
    const mapped = mapBrowserError(lastError);
    this.engineLastError = mapped.message;
    throw mapped;
  }

  async reset() {
    const browser = this.browser;
    if (browser) {
      try {
        await this.syncCookies(true);
      } catch {
        // Cookie sync is best effort.
      }
    }
    this.browser = null;
    this.page = null;
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    if (browser) await browser.close().catch(() => {});
  }

  async fetchRelated({ seedId, seedHandle = '', cursor = '' } = {}) {
    const result = await this.callRaw('relatedVideos', [String(seedId), String(seedHandle || ''), String(cursor || '')]);
    return {
      items: Array.isArray(result?.items) ? result.items : [],
      cursor: typeof result?.cursor === 'string' ? result.cursor : '',
    };
  }

  async searchVideos({ query, cursor = '', product = 'Top' } = {}) {
    const result = await this.callRaw('searchVideos', [String(query || ''), String(cursor || ''), { product }]);
    return {
      items: Array.isArray(result?.items) ? result.items : [],
      cursor: typeof result?.cursor === 'string' ? result.cursor : '',
    };
  }

  async userMedia({ handle, cursor = '' } = {}) {
    const screenName = String(handle || '');
    try {
      const result = await this.callRaw('userMedia', [screenName, String(cursor || '')]);
      return {
        items: Array.isArray(result?.items) ? result.items : [],
        cursor: typeof result?.cursor === 'string' ? result.cursor : '',
      };
    } catch (error) {
      // X now wants a user id on UserMedia and the in-page script sends a
      // screen name; the author's search query answers the same question.
      if (!/must be defined|Variable|422/i.test(String(error?.message || ''))) throw error;
      return this.searchVideos({ query: `from:${screenName} filter:videos`, cursor, product: 'Latest' });
    }
  }

  async fetchTweet({ tweetId } = {}) {
    const item = await this.callRaw('tweet', [String(tweetId || '')]);
    if (!item) throw new XError('no_video', '这条推文没有可播放的视频');
    return item;
  }

  async setLike({ tweetId, liked = true } = {}) {
    const id = String(tweetId || '');
    if (!/^\d{5,25}$/.test(id)) throw new XError('bad_tweet_id', '推文 ID 无效');
    await this.callRaw('setLike', [id, Boolean(liked)]);
    return { tweetId: id, liked: Boolean(liked) };
  }

  async healthCheck() {
    const started = this.now();
    try {
      await this.ensure();
      const ready = await this.browser.evaluate(this.page, 'typeof globalThis.XRF_API === "object"', {
        timeoutMs: 10_000,
      });
      if (!ready) throw new XError('browser_failed', 'XRF_API 不可用');
      return {
        ok: true,
        engine: 'browser',
        loggedIn: this.cookies.hasLogin(),
        pageUrl: this.page.url,
        running: true,
        checkedAt: this.now(),
        ms: this.now() - started,
      };
    } catch (error) {
      this.engineLastError = String(error?.message || error).slice(0, 300);
      return {
        ok: false,
        engine: 'browser',
        code: error?.code || 'unknown',
        reason: this.engineLastError,
        checkedAt: this.now(),
        ms: this.now() - started,
      };
    }
  }

  engineState() {
    return {
      engine: 'browser',
      running: Boolean(this.browser && this.page),
      pid: this.browser?.child?.pid || 0,
      lastError: this.engineLastError,
    };
  }

  async close() {
    await this.reset();
  }
}
