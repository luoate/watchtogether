// Admin console action handlers and state assembly extracted from wt-daemon.js.
// Keeps the CLI entrypoint focused on lifecycle and argument handling.

import {
  DEFAULT_CONFIG,
  applyConfigPatch,
  redactConfigForAdmin,
  resetConfigToDefaults,
  saveConfig,
} from './config.js';
import { runLoginHelper } from './x-login.js';

export function createAdminActions({
  runtime,
  config,
  cookies,
  direct,
  browser,
  hybrid,
  session,
  siteSessions,
  siteAuth,
  daemonFetch,
  setupOnly,
  controller,
  pendingRestart,
  applyRuntimeConfig,
  requestStop,
  directHLS = null,
}) {
  async function loginX() {
    if (session.loginBusy) throw new Error('登录窗口已经打开，请先完成上一次登录');
    session.loginBusy = true;
    try {
      const result = await runLoginHelper({
        config,
        cookies,
        dataDir: runtime.dataDir,
        logger: runtime.logger,
      });
      let account = null;
      if (cookies.hasLogin()) {
        try {
          account = await direct.accountCheck();
        } catch {
          account = null;
        }
      }
      if (account?.screenName) session.screenName = account.screenName;
      return {
        ok: true,
        verified: Boolean(result.verified && account),
        cookies: result.cookies,
        login: result.login,
        screenName: session.screenName,
      };
    } finally {
      session.loginBusy = false;
    }
  }

  return {
    openSite(site, view, instance) {
      return siteSessions.open(site, view, instance);
    },
    getSiteAuth: () => ({ siteAuth: siteAuth.snapshotAll() }),
    siteLogin: (site, opts) => siteAuth.login(site, opts),
    siteVerify: (site, opts) => siteAuth.verify(site, opts),
    siteLogout: (site, opts) => siteAuth.logout(site, opts),
    verifyAllSites: () => siteAuth.verifyAll(),
    async reconnect() {
      if (setupOnly) throw new Error('请先按照「本机服务与诊断」里的步骤配对电脑账号');
      direct.invalidateShell();
      await browser.reset();
      await controller().reconnect();
      return {};
    },
    loginX,
    importCookies(text) {
      const result = cookies.import(text);
      cookies.flushSync();
      siteAuth.noteXCookiesImported();
      return {
        format: result.format,
        accepted: result.accepted,
        total: result.total,
        login: result.login,
      };
    },
    async testX() {
      const result = await hybrid.healthCheck();
      if (!result.ok) {
        return { ok: false, engine: result.engine, reason: result.reason || result.code || '不可用' };
      }
      if (cookies.hasLogin()) {
        try {
          const account = await direct.accountCheck();
          if (account?.screenName) session.screenName = account.screenName;
        } catch {
          // The health check already proved X is reachable.
        }
      }
      return { ok: true, engine: result.engine, screenName: session.screenName };
    },
    async testYouTube(input = {}) {
      const [{ resolveYouTubeItem }, { parseMediaUrl }] = await Promise.all([
        import('../../../packages/agent-core/src/youtube.js'),
        import('../../../packages/shared/src/media.js'),
      ]);
      const raw = String(input?.url || input?.videoId || '').trim() || 'dQw4w9WgXcQ';
      const parsed = parseMediaUrl(raw);
      const rawId = parsed?.platform === 'youtube'
        ? parsed.rawId
        : (/^[A-Za-z0-9_-]{11}$/.test(raw) ? raw : '');
      if (!rawId) return { ok: false, reason: '无效的 YouTube 链接或视频 ID' };
      try {
        const item = await resolveYouTubeItem(rawId, { fetch: daemonFetch });
        return {
          ok: true,
          id: item.id,
          title: item.text,
          author: item.handle,
          durationMs: item.durationMs || 0,
        };
      } catch (error) {
        return {
          ok: false,
          code: error?.code || 'error',
          reason: String(error?.message || error),
        };
      }
    },
    async switchDirect() {
      const result = await hybrid.probe();
      return {
        ok: Boolean(result?.ok),
        engine: hybrid.state().engine,
        reason: result?.reason || result?.code || '',
      };
    },
    shutdown() {
      setTimeout(() => requestStop('admin'), 100);
      return { ok: true };
    },
    getSettings: () => ({
      settings: controller().computerSettings(),
      defaults: controller().computerDefaults(),
      writable: !setupOnly,
    }),
    getSiteAccess: (site) => controller().getSiteAccess(site),
    saveSiteAccess: (site, input) => controller().saveSiteAccess(site, input),
    saveSettings: (input) => controller().saveComputerSettings(input),
    resetSettings: (input) => controller().resetComputerSettings(input || {}),
    getConfig: () => ({
      config: redactConfigForAdmin(runtime.config),
      defaults: redactConfigForAdmin(DEFAULT_CONFIG),
      restartRequired: pendingRestart(),
    }),
    ...(directHLS ? {
      getStreaming: () => directHLS.getConfig(),
      saveStreaming: ({ config, revision }) => directHLS.saveConfig(config, revision),
      previewStreaming: ({ config, index }) => directHLS.preview(config, index),
    } : {}),
    saveConfig(input) {
      const next = applyConfigPatch(runtime.config, input);
      const saved = saveConfig(runtime.dataDir, next);
      const restartRequired = applyRuntimeConfig(saved);
      runtime.logger.info('本机配置已更新', { restartRequired });
      return { config: redactConfigForAdmin(runtime.config), restartRequired };
    },
    resetConfig() {
      const next = resetConfigToDefaults(runtime.config);
      const saved = saveConfig(runtime.dataDir, next);
      const restartRequired = applyRuntimeConfig(saved);
      runtime.logger.info('本机配置已恢复默认', { restartRequired });
      return { config: redactConfigForAdmin(runtime.config), restartRequired };
    },
  };
}

export function createAdminState({
  runtime,
  config,
  cookies,
  direct,
  browser,
  hybrid,
  session,
  siteSessions,
  siteAuth,
  memoryProbe,
  setupOnly,
  getService,
  pendingRestart,
  proxyLabel,
}) {
  return async function adminState() {
    const service = getService();
    const computer = service
      ? await service.controller.computerState()
      : { configured: false, running: false, online: false, keyId: '', rooms: [], error: setupOnly ? '尚未配对' : '服务启动中' };
    const engine = hybrid.state();
    const browserState = browser.engineState();
    const memoryMb = engine.engine === 'browser' && browserState.pid
      ? await memoryProbe(browserState.pid)
      : 0;
    return {
      now: Date.now(),
      node: process.version,
      dataDir: runtime.dataDir,
      uptimeMs: Date.now() - session.startedAt,
      serverUrl: config.serverUrl,
      proxy: proxyLabel(config),
      computer,
      starterQueue: await service?.controller.starterQueueState(),
      engine: {
        mode: engine.mode,
        engine: engine.engine,
        degradeReason: engine.degradeReason,
        degradedAt: engine.degradedAt,
        direct: direct.engineState(),
        browser: { ...browserState, memoryMb },
      },
      x: {
        cookies: cookies.count(),
        login: cookies.hasLogin(),
        names: cookies.names(),
        screenName: session.screenName,
      },
      siteLogins: siteSessions.snapshot(),
      siteAuth: siteAuth.snapshotAll(),
      admin: {
        host: config.adminHttp.host,
        port: config.adminHttp.port,
        restartRequired: pendingRestart(),
      },
    };
  };
}
