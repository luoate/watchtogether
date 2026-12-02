import { spawn } from 'node:child_process';
import { mkdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { PEER_INSTANCES, SITE_NAMES, siteAccountUrl } from '@wt/shared';
import { CdpConnection, findBrowserPath } from './cdp-client.js';
import { fetchAccountHome, fetchDouyinMetadata } from './account-home.js';

// Runs inside an isolated world in the dedicated Bilibili window. Only the
// boolean account status crosses the pipe back to the console.
async function readLoginFlag() {
  if (!['https://passport.bilibili.com', 'https://www.bilibili.com', 'https://space.bilibili.com'].includes(location.origin)) return null;
  const response = await fetch('https://api.bilibili.com/x/web-interface/nav', {
    credentials: 'include', cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(6000),
  });
  if (!response.ok) return null;
  const { code, data } = await response.json();
  if (code === 0 && data?.isLogin === true) return true;
  if ((code === -101 || code === 0) && data?.isLogin === false) return false;
  return null;
}

function youtubeLoginFlag() {
  if (location.origin !== 'https://www.youtube.com' || document.visibilityState !== 'visible') return null;
  const flag = window.ytcfg?.get?.('LOGGED_IN');
  return typeof flag === 'boolean' ? flag : null;
}

// Other providers expose their signed-in account controls in the site UI.
// Use affirmative, visible controls. A missing login button proves nothing.
const accountControls = {
  youtube: ['ytd-masthead #avatar-btn img[src]', 'ytd-masthead a[href*="accounts.google.com"]'],
  peertube: ['.buttons-container .logged-in-container .username', '.buttons-container my-login-link a'],
  twitch: ['[data-a-target="user-menu-item-logout"]', '[data-a-target="login-button"]'],
  tiktok: ['[data-e2e="logout"], a[data-e2e="nav-profile"][href^="/@"]', '[data-e2e="top-login-button"], [data-e2e="nav-login-button"]'],
  douyin: [
    'header a[href^="/logout"], [data-e2e="user-menu-logout"], [data-e2e="top-avatar"] a[href*="/user/"], [data-e2e="top-avatar"] img[src], [data-e2e="user-menu"] a[href*="/user/self"], #douyin-header a[href*="/user/self"], header a[href*="/user/self"] img[src], [data-e2e="douyin-navigation"] a[href*="/user/self"] img[src]',
    '[data-e2e="top-login-button"], [data-e2e="login-button"], #douyin-header-login-btn',
  ],
  vimeo: ['header a[href^="/log_out"], nav a[href^="/log_out"], [role="menu"] a[href^="/log_out"]', 'header a[href^="/log_in"], nav a[href^="/log_in"]'],
};

function readAccountControls(origin, selectors) {
  if (location.origin !== origin) return null;
  const visible = node => node.getClientRects().length && getComputedStyle(node).visibility === 'visible';
  let [member, guest] = selectors.map(selector => Array.from(document.querySelectorAll(selector)).some(visible));
  const controls = document.querySelectorAll('header button, nav button, [role="menu"] [role="menuitem"], [role="menu"] button, [role="menu"] a, [data-e2e="user-menu"] button');
  for (const el of controls) {
    if (!visible(el)) continue;
    const label = (el.getAttribute('aria-label') || el.textContent).trim();
    if (/^(退出登录|登出|登出帳號|登出帳戶|log out|sign out)$/i.test(label)) member = true;
    if (/^(登录|登入|log in|sign in)$/i.test(label)) guest = true;
  }
  if (member === guest) return null;
  return member;
}

function loginExpression(site, origin) {
  return site === 'bilibili' ? '(' + readLoginFlag.toString() + ')()'
    : '(' + readAccountControls.toString() + ')(' + JSON.stringify(origin) + ',' + JSON.stringify(accountControls[site]) + ')';
}

function connectPipe(child) {
  const [, , , writer, reader] = child.stdio;
  const connection = new CdpConnection({
    send: message => writer.write(message + '\0'),
    close() { writer.end(); reader.destroy(); },
  });
  let pending = '';
  reader.setEncoding('utf8');
  reader.on('data', chunk => {
    const messages = (pending + chunk).split('\0');
    pending = messages.pop();
    for (const message of messages) connection.handleMessage(message);
  });
  const closed = () => connection.handleClose();
  writer.on('error', closed);
  reader.on('error', closed);
  reader.once('close', closed);
  child.once('error', closed);
  child.once('exit', closed);
  return connection;
}

const DOUYIN_AUTH_COOKIES = new Set(['sessionid', 'sessionid_ss', 'sid_guard', 'uid_tt', 'uid_tt_ss']);

async function checkDouyinCookies(send, sessionId) {
  let list = null;
  if (sessionId) {
    try {
      const res = await send('Network.getCookies', { urls: ['https://www.douyin.com', 'https://douyin.com'] }, sessionId);
      if (Array.isArray(res?.cookies)) list = res.cookies;
    } catch {
      // Fall through to Storage.getCookies.
    }
  }
  if (!list) {
    try {
      const res = await send('Storage.getCookies', {}, sessionId || '');
      if (Array.isArray(res?.cookies)) {
        list = res.cookies.filter((c) => /(?:^|\.)douyin\.com$/i.test(String(c.domain || '')));
      }
    } catch {
      return null;
    }
  }
  if (!list || !list.length) return null;
  const nowSec = Date.now() / 1000;
  return list.some((c) => (
    DOUYIN_AUTH_COOKIES.has(c.name)
    && String(c.value || '').trim().length > 0
    && (!c.expires || c.expires === -1 || c.expires > nowSec)
  ));
}

async function checkWindow(connection, site, origin, preferredTarget) {
  const send = (method, params, sessionId) => connection.send(method, params, sessionId, { timeoutMs: 8500 });
  const { targetInfos } = await send('Target.getTargets');
  const pages = targetInfos.filter(t => t.type === 'page' && (site === 'bilibili'
    ? /^https:\/\/(?:passport|www|space)\.bilibili\.com(?:\/|$)/.test(t.url)
    : site === 'douyin'
      ? /^https:\/\/(?:www|sso|login|live|creator)\.douyin\.com(?:\/|$)/.test(t.url)
      : (t.url === origin || t.url.startsWith(origin + '/'))));
  if (!pages.length) {
    if (site === 'douyin') {
      const cookieFlag = await checkDouyinCookies(send, '');
      if (typeof cookieFlag === 'boolean') return cookieFlag;
    }
    return 'waiting';
  }
  pages.sort((a, b) => Number(b.targetId === preferredTarget) - Number(a.targetId === preferredTarget));
  for (const target of pages) {
    const value = await checkPage(send, target, site, origin, pages.length > 1);
    if (typeof value === 'boolean') return value;
  }
  return null;
}

async function checkPage(send, target, site, origin, multiplePages) {
  const { sessionId } = await send('Target.attachToTarget', { targetId: target.targetId, flatten: true });
  try {
    if (site === 'youtube') {
      const { result } = await send('Runtime.evaluate', {
        expression: '(' + youtubeLoginFlag.toString() + ')()',
        returnByValue: true,
      }, sessionId);
      if (typeof result?.value === 'boolean') return result.value;
    }
    const { frameTree } = await send('Page.getFrameTree', {}, sessionId);
    const { executionContextId } = await send('Page.createIsolatedWorld', {
      frameId: frameTree.frame.id, worldName: 'WatchTogether account status',
    }, sessionId);
    const expression = loginExpression(site, origin);
    const { result } = await send('Runtime.evaluate', {
      expression: multiplePages && site !== 'bilibili' ? 'document.visibilityState === "visible" ? ' + expression + ' : null' : expression,
      contextId: executionContextId,
      awaitPromise: true, returnByValue: true,
    }, sessionId);
    if (typeof result?.value === 'boolean') return result.value;
    if (site === 'douyin') return await checkDouyinCookies(send, sessionId);
    return null;
  } finally {
    await send('Target.detachFromTarget', { sessionId }).catch(() => {});
  }
}

async function createSession({ dataDir, browserPath, storage, launch, proxyForSite }, site, instance) {
  const key = 'siteLogin:' + (instance || site);
  const origin = new URL(siteAccountUrl(site, 'home', instance)).origin;
  const profile = path.resolve(dataDir, 'site-profiles', site, instance || '');
  let active = null;
  let starting = null;
  let openingView;
  let timer = null;
  let state = 'idle';
  const saved = await storage.get(key);
  let lastCheck = saved[key] || null;
  let generation = 0;
  let preferredTarget;
  let stopped = false;
  let feedJob;
  let background;

  function snapshot() { return { state, lastCheck }; }
  async function recordCheck(signedIn) {
    if (signedIn === lastCheck?.signedIn && Date.now() - lastCheck.at <= 60_000) return;
    lastCheck = { signedIn, at: Date.now() };
    await storage.set({ [key]: lastCheck });
  }
  function finish(connection) {
    if (connection !== active) return;
    clearTimeout(timer);
    active = null;
    generation++;
    // A window the daemon closed right after confirming a login keeps the
    // signed-in state; only an abrupt/user-driven close lands on 'closed'.
    if (state !== 'signedIn' && state !== 'signedOut') state = 'closed';
  }
  // The dedicated window exists to capture a login. Once the poll observes a
  // fresh signed-in state (a transition out of waiting/signedOut), the daemon
  // closes the window itself — the profile persists, so nothing is lost, and
  // the user is not left with a dangling browser window to close by hand.
  async function closeActiveWindow() {
    const connection = active;
    if (!connection || connection.closed) return;
    clearTimeout(timer);
    finish(connection);
    await connection.send('Browser.close', {}, '', { timeoutMs: 2500 }).catch(() => {});
    connection.handleClose();
    connection.close();
  }
  async function poll(connection, version) {
    if (connection !== active || version !== generation) return;
    const value = await checkWindow(connection, site, origin, preferredTarget).catch(() => null);
    if (connection !== active || version !== generation) return;
    if (connection.closed) { finish(connection); return; }
    let nextCheckMs = site === 'bilibili' ? 6000 : 2000;
    let confirmedLogin = false;
    if (typeof value === 'boolean') {
      nextCheckMs = value ? 15_000 : 3000;
      await recordCheck(value);
      if (connection !== active || version !== generation) return;
      // Only a transition INTO signed-in state (after the window was opened
      // showing logged-out/waiting) means "login just completed". A window
      // opened while already signed in stays open so the user can browse.
      confirmedLogin = value && state !== 'signedIn' && state !== 'closed';
      state = value ? 'signedIn' : 'signedOut';
    } else {
      state = value === 'waiting' ? 'waiting' : 'unavailable';
    }
    if (confirmedLogin) {
      await closeActiveWindow();
      return;
    }
    if (connection === active && version === generation) {
      timer = setTimeout(() => void poll(connection, version), nextCheckMs);
      timer.unref();
    }
  }

  async function hasProfile() {
    return Boolean((await stat(profile).catch(() => null))?.isDirectory());
  }

  async function launchProfile(url, headless) {
    const executable = findBrowserPath(browserPath());
    if (!executable) throw new Error('请安装 Chrome 或 Edge，或在本机配置中填写浏览器路径。');
    await mkdir(profile, { recursive: true, mode: 0o700 });
    if (stopped) throw new Error('服务正在关闭');
    const proxyUrl = String(proxyForSite?.(site) || '').trim();
    const args = [
      '--user-data-dir=' + profile, '--no-first-run', '--no-default-browser-check',
      '--disable-background-mode', '--remote-debugging-pipe',
      ...(proxyUrl ? ['--proxy-server=' + proxyUrl] : []),
      ...(headless ? ['--headless=new'] : ['--new-window']), url,
    ];
    const child = launch(executable, args, { windowsHide: headless, stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
    const connection = connectPipe(child);
    if (headless) background = connection;
    else active = connection;
    child.once('exit', () => finish(connection));
    try {
      await connection.send('Browser.getVersion', {}, '', { timeoutMs: 12_000 });
      if (connection.closed || stopped) throw new Error('窗口已关闭');
    } catch {
      finish(connection);
      connection.close();
      throw new Error('无法连接专用窗口。请关闭之前打开的本站专用窗口，再重试。');
    }
    return connection;
  }

  async function open(view) {
    if (stopped) throw new Error('服务正在关闭');
    const url = siteAccountUrl(site, view, instance);
    if (!url) throw Object.assign(new Error('打开方式无效'), { status: 400 });
    if (starting) {
      if (view === openingView) return starting;
      await starting;
      return open(view);
    }
    openingView = view;
    const pendingFeed = feedJob;
    starting = (async () => {
      if (pendingFeed && !active) await pendingFeed.catch(() => {});
      if (!active || active.closed) {
        await launchProfile(url, false);
      } else {
        const target = await active.send('Target.createTarget', { url }, '', { timeoutMs: 5000 });
        preferredTarget = target.targetId;
      }
      clearTimeout(timer);
      state = 'checking';
      void poll(active, ++generation);
      return { opened: true, ...snapshot() };
    })();
    try { return await starting; } finally { starting = null; }
  }
  async function verifyHeadless() {
    if (stopped) throw new Error('服务正在关闭');
    if (active && !active.closed) {
      const value = await checkWindow(active, site, origin, preferredTarget).catch(() => null);
      if (typeof value === 'boolean') {
        await recordCheck(value);
        state = value ? 'signedIn' : 'signedOut';
      }
      return { checked: typeof value === 'boolean', ...snapshot() };
    }
    if (!(await hasProfile())) {
      return { checked: false, ...snapshot() };
    }
    if (feedJob) {
      await feedJob.catch(() => {});
      return { checked: Boolean(lastCheck), ...snapshot() };
    }
    const url = siteAccountUrl(site, 'home', instance);
    state = 'checking';
    let checked = false;
    feedJob = (async () => {
      try {
        const connection = await launchProfile(url, true);
        for (let attempt = 0; attempt < 4; attempt += 1) {
          if (stopped || connection.closed) break;
          await new Promise((r) => setTimeout(r, attempt === 0 ? 2200 : 1500));
          const value = await checkWindow(connection, site, origin, undefined).catch(() => null);
          if (typeof value === 'boolean') {
            await recordCheck(value);
            state = value ? 'signedIn' : 'signedOut';
            checked = true;
            break;
          }
        }
        if (!checked) state = lastCheck?.signedIn ? 'signedIn' : 'unavailable';
      } catch {
        state = lastCheck?.signedIn ? 'signedIn' : 'unavailable';
      } finally {
        if (background) {
          await background.send('Browser.close', {}, '', { timeoutMs: 2500 }).catch(() => {});
          background.close();
          background = null;
        }
      }
    })();
    try { await feedJob; } finally { feedJob = null; }
    return { checked, ...snapshot() };
  }

  async function logout() {
    clearTimeout(timer);
    generation += 1;
    if (background) {
      await background.send('Browser.close', {}, '', { timeoutMs: 2000 }).catch(() => {});
      background.handleClose();
      background.close();
      background = null;
    }
    if (active) {
      const connection = active;
      finish(connection);
      await connection.send('Browser.close', {}, '', { timeoutMs: 2000 }).catch(() => {});
      connection.handleClose();
      connection.close();
    }
    await rm(profile, { recursive: true, force: true }).catch(() => {});
    lastCheck = null;
    state = 'idle';
    await storage.remove?.(key);
    return snapshot();
  }

  return {
    open, snapshot, hasProfile, verifyHeadless, logout,
    async homepage() {
      if (stopped) throw new Error('服务正在关闭');
      if (feedJob) return feedJob;
      const pendingOpen = starting;
      feedJob = (async () => {
        if (pendingOpen) await pendingOpen;
        const expression = loginExpression(site, origin);
        if (active && !active.closed) return fetchAccountHome(active, site, expression, true);
        // The owner may close the login window immediately after scanning the
        // QR code, before the periodic check sees the newly signed-in page.
        if (!lastCheck?.signedIn && !(await stat(profile).catch(() => null))?.isDirectory()) {
          throw new Error('请先在电脑端登录' + SITE_NAMES[site] + '并检查登录状态');
        }
        try {
          const connection = await launchProfile('about:blank', true);
          const page = await fetchAccountHome(connection, site, expression, false);
          await recordCheck(true);
          return page;
        } catch (error) {
          if (error.code === 'login_required') await recordCheck(false);
          throw error;
        } finally {
          if (background) {
            await background.send('Browser.close', {}, '', { timeoutMs: 2500 }).catch(() => {});
            background.close();
            background = null;
          }
        }
      })();
      try { return await feedJob; } finally { feedJob = null; }
    },
    // One video's metadata through this site's dedicated profile. Douyin is
    // the only consumer today; other sites return null instead of launching a
    // browser the player doesn't need.
    async metadata(rawId) {
      if (stopped || site !== 'douyin') return null;
      if (!(await stat(profile).catch(() => null))?.isDirectory()) return null;
      if (feedJob) await feedJob.catch(() => {});
      const job = (async () => {
        try {
          const connection = await launchProfile('about:blank', true);
          try {
            return await fetchDouyinMetadata(connection, rawId);
          } finally {
            if (background) {
              await background.send('Browser.close', {}, '', { timeoutMs: 2500 }).catch(() => {});
              background.close();
              background = null;
            }
          }
        } catch {
          return null;
        }
      })();
      return job;
    },
    close() {
      stopped = true;
      if (background) { background.handleClose(); background.close(); }
      if (!active) return;
      const connection = active;
      finish(connection);
      connection.handleClose();
      connection.close();
    },
  };
}

export async function createSiteSessions({ dataDir, browserPath, storage, launch = spawn, proxyForSite = null }) {
  const sessions = new Map();
  for (const site of Object.keys(SITE_NAMES).filter(id => id !== 'x')) {
    for (const instance of site === 'peertube' ? PEER_INSTANCES : [undefined]) {
      sessions.set(instance || site, await createSession({ dataDir, browserPath, storage, launch, proxyForSite }, site, instance));
    }
  }
  const accountHomes = Object.fromEntries(['bilibili', 'douyin'].map(site => [site, {
    available: () => sessions.get(site).snapshot().lastCheck?.signedIn === true,
    fetchPage: () => sessions.get(site).homepage(),
  }]));
  const metadataProviders = {
    douyin: (rawId) => sessions.get('douyin').metadata(rawId),
  };
  function resolveSession(site, instance) {
    if (site === 'x') return null;
    const key = site === 'peertube' ? (instance || PEER_INSTANCES[0]) : site;
    return sessions.get(key) || null;
  }
  return {
    accountHomes, bilibiliHome: accountHomes.bilibili, metadataProviders,
    open(site, view, instance) {
      if (site === 'x' || !siteAccountUrl(site, view, instance)) {
        throw Object.assign(new Error('站点、实例或打开方式无效'), { status: 400 });
      }
      return resolveSession(site, instance).open(view);
    },
    verify(site, instance) {
      const session = resolveSession(site, instance);
      if (!session) throw Object.assign(new Error('不支持核验该站点'), { status: 400 });
      return session.verifyHeadless();
    },
    logout(site, instance) {
      const session = resolveSession(site, instance);
      if (!session) throw Object.assign(new Error('不支持退出该站点'), { status: 400 });
      return session.logout();
    },
    async hasProfile(site, instance) {
      const session = resolveSession(site, instance);
      return session ? session.hasProfile() : false;
    },
    snapshot() { return Object.fromEntries(Array.from(sessions, ([key, session]) => [key, session.snapshot()])); },
    close() { for (const session of sessions.values()) session.close(); },
  };
}
