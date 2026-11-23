// Hybrid router.
//
// `auto` starts on the direct engine. Only block/structure failures degrade to
// the headless browser; auth and rate-limit failures are returned unchanged
// because a browser sees the same answer. A background probe moves the daemon
// back to the direct engine once it works again, and the idle timer in the
// browser provider shuts the browser down.

import { isDegradableError } from './x-errors.js';

export class HybridXProvider {
  constructor({
    config,
    logger,
    direct,
    browser,
    now = Date.now,
  }) {
    this.config = config;
    this.x = config.x;
    this.logger = logger;
    this.direct = direct;
    this.browser = browser;
    this.now = now;
    this.mode = config.x.mode;
    this.engine = this.mode === 'browser' ? 'browser' : 'direct';
    this.degradedAt = 0;
    this.degradeReason = '';
    this.lastProbeAt = 0;
    this.probeTimer = null;
  }

  state() {
    return {
      mode: this.mode,
      engine: this.engine,
      degradedAt: this.degradedAt,
      degradeReason: this.degradeReason,
      lastProbeAt: this.lastProbeAt,
    };
  }

  degrade(error, method) {
    if (this.engine === 'browser') return;
    this.engine = 'browser';
    this.degradedAt = this.now();
    this.degradeReason = `${method}: ${String(error?.message || error).slice(0, 200)}`;
    this.logger?.warn('直接引擎被拦截，切换到浏览器兜底', {
      code: error?.code,
      method,
    });
    this.startProbe();
  }

  startProbe() {
    if (this.probeTimer || this.mode !== 'auto') return;
    const interval = Math.max(60_000, this.x.probeIntervalMs);
    this.probeTimer = setInterval(() => {
      this.probe().catch(() => {});
    }, interval);
    this.probeTimer.unref?.();
  }

  stopProbe() {
    if (!this.probeTimer) return;
    clearInterval(this.probeTimer);
    this.probeTimer = null;
  }

  // `x.mode`, the probe cadence and the browser process are the only things
  // this router caches; the engines read their own config on every call.
  // Switching to `direct` gives the browser's memory back immediately.
  updateConfig(nextX = this.config.x) {
    const previousProbe = Number(this.x?.probeIntervalMs) || 0;
    this.x = nextX;
    this.mode = nextX.mode;
    if (this.mode === 'direct') {
      this.engine = 'direct';
      this.degradeReason = '';
      this.stopProbe();
      this.browser.close?.().catch(() => {});
    } else if (this.mode === 'browser') {
      this.engine = 'browser';
      this.stopProbe();
    } else if (this.engine === 'browser') {
      this.startProbe();
    }
    if (this.probeTimer && Number(nextX.probeIntervalMs) !== previousProbe) {
      this.stopProbe();
      this.startProbe();
    }
    return { mode: this.mode, engine: this.engine };
  }

  async probe() {
    this.lastProbeAt = this.now();
    const result = await this.direct.healthCheck({ freshShell: true });
    if (!result.ok) return result;
    this.engine = 'direct';
    this.degradeReason = '';
    this.stopProbe();
    this.logger?.info('直接引擎已恢复，关闭浏览器兜底');
    this.browser.close?.().catch(() => {});
    return result;
  }

  async call(method, args) {
    const directFirst = this.mode === 'direct' || (this.mode === 'auto' && this.engine === 'direct');
    if (directFirst) {
      try {
        return await this.direct[method](args);
      } catch (error) {
        if (this.mode !== 'auto' || !isDegradableError(error)) throw error;
        this.degrade(error, method);
        return this.callBrowser(method, args, error);
      }
    }
    return this.callBrowser(method, args);
  }

  async callBrowser(method, args, directError = null) {
    try {
      return await this.browser[method](args);
    } catch (error) {
      // A missing or crashed browser should not turn into a dead service when
      // the account itself is fine.
      if (this.mode === 'auto' && ['browser_missing', 'browser_launch_failed'].includes(error?.code)) {
        this.engine = 'direct';
        this.degradeReason = '';
        this.logger?.warn('浏览器兜底不可用，回到直接引擎', { code: error.code });
        // The request that triggered the degrade already failed on the direct
        // engine, so report that error instead of replaying it immediately.
        if (directError) throw directError;
        return this.direct[method](args);
      }
      throw error;
    }
  }

  fetchRelated(input) {
    return this.call('fetchRelated', input);
  }

  searchVideos(input) {
    return this.call('searchVideos', input);
  }

  userMedia(input) {
    return this.call('userMedia', input);
  }

  fetchTweet(input) {
    return this.call('fetchTweet', input);
  }

  setLike(input) {
    return this.call('setLike', input);
  }

  async healthCheck() {
    if (this.mode === 'browser' || this.engine === 'browser') {
      const browserResult = await this.browser.healthCheck();
      if (browserResult.ok || this.mode === 'browser') return browserResult;
    }
    return this.direct.healthCheck();
  }

  async close() {
    this.stopProbe();
    await Promise.allSettled([
      Promise.resolve().then(() => this.direct.close?.()),
      Promise.resolve().then(() => this.browser.close?.()),
    ]);
  }
}
