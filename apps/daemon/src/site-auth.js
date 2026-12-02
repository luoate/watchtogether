// Unified login-state facade across every supported video site.
//
// X keeps its cookie-based direct/browser engine while the other seven sites
// keep dedicated browser profiles (site-session.js). This module exposes one
// state shape, one set of login / verify / logout actions, and a serial
// background verification scheduler so every site is first-class in the
// console and HTTP API.

import { PEER_INSTANCES, SITE_NAMES } from '@wt/shared';

export const LOGIN_OPTIONAL_SITES = new Set(['youtube', 'peertube', 'twitch', 'vimeo']);

const X_STORAGE_KEY = 'siteLogin:x';

function validSite(site) {
  return Object.hasOwn(SITE_NAMES, String(site || ''));
}

function normalizeInstance(site, instance) {
  if (site !== 'peertube') return undefined;
  return PEER_INSTANCES.includes(instance) ? instance : PEER_INSTANCES[0];
}

export async function createSiteAuth({
  cookies,
  direct,
  session,
  siteSessions,
  storage,
  loginX,
  logger = null,
}) {
  const saved = (await storage?.get?.(X_STORAGE_KEY)) || {};
  let xLastCheck = saved[X_STORAGE_KEY] || null;
  let xState = cookies?.hasLogin?.()
    ? (xLastCheck?.signedIn === false ? 'expired' : 'signedIn')
    : 'idle';
  let verifyAllRunning = null;
  let initialTimer = null;
  let intervalTimer = null;
  let stopped = false;

  async function persistXCheck(signedIn, detail = '') {
    xLastCheck = { signedIn, at: Date.now(), ...(detail ? { detail } : {}) };
    await storage?.set?.({ [X_STORAGE_KEY]: xLastCheck });
  }

  function xSnapshot() {
    const hasLogin = Boolean(cookies?.hasLogin?.());
    let state = xState;
    if (state !== 'checking') {
      if (!hasLogin) state = xLastCheck ? 'signedOut' : 'idle';
      else if (state !== 'expired') state = 'signedIn';
    }
    return {
      site: 'x',
      key: 'x',
      label: SITE_NAMES.x,
      authMode: 'cookie',
      loginOptional: false,
      state,
      account: session?.screenName ? `@${String(session.screenName).replace(/^@/, '')}` : '',
      hasSessionData: hasLogin || Boolean(cookies?.count?.() > 0),
      lastCheck: xLastCheck,
    };
  }

  function otherSnapshot(site, instance, rawMap) {
    const host = normalizeInstance(site, instance);
    const key = site === 'peertube' ? host : site;
    const raw = rawMap?.[key] || { state: 'idle', lastCheck: null };
    const lastCheck = raw.lastCheck || null;
    let state = raw.state || 'idle';
    if ((state === 'idle' || state === 'closed') && lastCheck) {
      state = lastCheck.signedIn ? 'signedIn' : 'signedOut';
    }
    return {
      site,
      key,
      label: SITE_NAMES[site],
      authMode: 'profile',
      loginOptional: LOGIN_OPTIONAL_SITES.has(site),
      state,
      account: '',
      hasSessionData: Boolean(lastCheck || state === 'signedIn' || state === 'waiting' || state === 'checking'),
      lastCheck,
    };
  }

  function snapshot(site, instance) {
    if (!validSite(site)) {
      throw Object.assign(new Error(`未知站点：${site}`), { status: 400 });
    }
    if (site === 'x') return xSnapshot();
    return otherSnapshot(site, instance, siteSessions?.snapshot?.() || {});
  }

  function snapshotAll() {
    const raw = siteSessions?.snapshot?.() || {};
    const out = { x: xSnapshot() };
    for (const site of Object.keys(SITE_NAMES)) {
      if (site === 'x') continue;
      if (site === 'peertube') {
        out.peertube = otherSnapshot('peertube', PEER_INSTANCES[0], raw);
        for (const host of PEER_INSTANCES) {
          out[host] = otherSnapshot('peertube', host, raw);
        }
      } else {
        out[site] = otherSnapshot(site, undefined, raw);
      }
    }
    return out;
  }

  async function verifyX() {
    if (!cookies?.hasLogin?.()) {
      xState = 'signedOut';
      await persistXCheck(false, '未检测到 X 登录 Cookie');
      return { ok: false, checked: true, ...xSnapshot() };
    }
    xState = 'checking';
    try {
      const account = await direct.accountCheck();
      if (account?.screenName && session) session.screenName = account.screenName;
      xState = 'signedIn';
      await persistXCheck(true, account?.screenName ? `@${account.screenName}` : '');
      return { ok: true, checked: true, ...xSnapshot() };
    } catch (error) {
      const msg = String(error?.message || error);
      const authFailed = error?.code === 'auth_required' || /401|403|未登录|失效|过期/i.test(msg);
      xState = authFailed ? 'expired' : (cookies.hasLogin() ? 'signedIn' : 'signedOut');
      if (authFailed) await persistXCheck(false, msg.slice(0, 120));
      return { ok: !authFailed, checked: true, error: msg, ...xSnapshot() };
    }
  }

  async function login(site, { instance } = {}) {
    if (!validSite(site)) throw Object.assign(new Error(`未知站点：${site}`), { status: 400 });
    if (site === 'x') {
      const result = await loginX();
      if (result?.login) {
        xState = 'signedIn';
        await persistXCheck(true, result.screenName ? `@${result.screenName}` : '');
      }
      return { ...result, auth: xSnapshot() };
    }
    const host = normalizeInstance(site, instance);
    const result = await siteSessions.open(site, 'login', host);
    return { ...result, auth: snapshot(site, host) };
  }

  async function verify(site, { instance, headless = true } = {}) {
    if (!validSite(site)) throw Object.assign(new Error(`未知站点：${site}`), { status: 400 });
    if (site === 'x') return verifyX();
    const host = normalizeInstance(site, instance);
    if (!headless) {
      const result = await siteSessions.open(site, 'home', host);
      return { ...result, auth: snapshot(site, host) };
    }
    const result = await siteSessions.verify(site, host);
    return { ...result, auth: snapshot(site, host) };
  }

  async function logout(site, { instance } = {}) {
    if (!validSite(site)) throw Object.assign(new Error(`未知站点：${site}`), { status: 400 });
    if (site === 'x') {
      cookies?.clear?.();
      cookies?.flushSync?.();
      if (session) session.screenName = '';
      xLastCheck = null;
      xState = 'idle';
      await storage?.remove?.(X_STORAGE_KEY);
      return { ok: true, auth: xSnapshot() };
    }
    const host = normalizeInstance(site, instance);
    await siteSessions.logout(site, host);
    return { ok: true, auth: snapshot(site, host) };
  }

  async function verifyAll() {
    if (verifyAllRunning) return verifyAllRunning;
    verifyAllRunning = (async () => {
      const results = {};
      if (!stopped && cookies?.hasLogin?.()) {
        results.x = await verifyX().catch((err) => ({ ok: false, error: String(err?.message || err) }));
      }
      for (const site of Object.keys(SITE_NAMES)) {
        if (stopped || site === 'x') continue;
        const targets = site === 'peertube' ? PEER_INSTANCES : [undefined];
        for (const host of targets) {
          if (stopped) break;
          const has = await siteSessions?.hasProfile?.(site, host).catch(() => false);
          if (!has) continue;
          const key = site === 'peertube' ? host : site;
          try {
            results[key] = await siteSessions.verify(site, host);
          } catch (error) {
            logger?.debug?.('后台核验站点登录态跳过', { site: key, message: String(error?.message || error) });
          }
        }
      }
      return { ok: true, results, siteAuth: snapshotAll() };
    })();
    try {
      return await verifyAllRunning;
    } finally {
      verifyAllRunning = null;
    }
  }

  function startBackgroundChecks({ initialDelayMs = 15_000, intervalMs = 6 * 60 * 60 * 1000 } = {}) {
    stop();
    stopped = false;
    initialTimer = setTimeout(() => {
      initialTimer = null;
      if (!stopped) void verifyAll();
    }, initialDelayMs);
    initialTimer.unref();
    intervalTimer = setInterval(() => {
      if (!stopped) void verifyAll();
    }, intervalMs);
    intervalTimer.unref();
  }

  function stop() {
    stopped = true;
    if (initialTimer) { clearTimeout(initialTimer); initialTimer = null; }
    if (intervalTimer) { clearInterval(intervalTimer); intervalTimer = null; }
  }

  return {
    snapshot,
    snapshotAll,
    login,
    verify,
    logout,
    verifyAll,
    noteXCookiesImported() {
      xState = cookies?.hasLogin?.() ? 'signedIn' : 'signedOut';
    },
    startBackgroundChecks,
    stop,
  };
}
