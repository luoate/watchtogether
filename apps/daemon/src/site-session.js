import { spawn } from 'node:child_process';
import { mkdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { PEER_INSTANCES, SITE_NAMES, siteAccountUrl } from '@wt/shared';
import { CdpConnection, findBrowserPath } from './cdp-client.js';
import { fetchAccountHome } from './account-home.js';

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
    'header a[href^="/logout"], [data-e2e="user-menu-logout"], [data-e2e="top-avatar"] a[href*="/user/"], [data-e2e="top-avatar"] img[src], [data-e2e="user-menu"] a[href*="/user/self"]',
    '[data-e2e="top-login-button"], [data-e2e="login-button"]',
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

async function checkWindow(connection, site, origin, preferredTarget) {
  const send = (method, params, sessionId) => connection.send(method, params, sessionId, { timeoutMs: 8500 });
  const { targetInfos } = await send('Target.getTargets');
  const pages = targetInfos.filter(t => t.type === 'page' && (site === 'bilibili'
    ? /^https:\/\/(?:passport|www|space)\.bilibili\.com\//.test(t.url) : t.url.startsWith(origin + '/')));
  if (!pages.length) return 'waiting';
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
    return typeof result?.value === 'boolean' ? result.value : null;
  } finally {
    await send('Target.detachFromTarget', { sessionId }).catch(() => {});
  }
}

async function createSession({ dataDir, browserPath, storage, launch }, site, instance) {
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
    state = 'closed';
  }
  async function poll(connection, version) {
    if (connection !== active || version !== generation) return;
    const value = await checkWindow(connection, site, origin, preferredTarget).catch(() => null);
    if (connection !== active || version !== generation) return;
    if (connection.closed) { finish(connection); return; }
    let nextCheckMs = site === 'bilibili' ? 6000 : 2000;
    if (typeof value === 'boolean') {
      nextCheckMs = value ? 15_000 : 3000;
      await recordCheck(value);
      if (connection !== active || version !== generation) return;
      state = value ? 'signedIn' : 'signedOut';
    } else {
      state = value === 'waiting' ? 'waiting' : 'unavailable';
    }
    if (connection === active && version === generation) {
      timer = setTimeout(() => void poll(connection, version), nextCheckMs);
      timer.unref();
    }
  }

  async function launchProfile(url, headless) {
    const executable = findBrowserPath(browserPath());
    if (!executable) throw new Error('请安装 Chrome 或 Edge，或在本机配置中填写浏览器路径。');
    await mkdir(profile, { recursive: true, mode: 0o700 });
    if (stopped) throw new Error('服务正在关闭');
    const child = launch(executable, [
      '--user-data-dir=' + profile, '--no-first-run', '--no-default-browser-check',
      '--disable-background-mode', '--remote-debugging-pipe', ...(headless ? ['--headless=new'] : ['--new-window']), url,
    ], { windowsHide: headless, stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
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
  return {
    open, snapshot,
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

export async function createSiteSessions({ dataDir, browserPath, storage, launch = spawn }) {
  const sessions = new Map();
  for (const site of Object.keys(SITE_NAMES).filter(id => id !== 'x')) {
    for (const instance of site === 'peertube' ? PEER_INSTANCES : [undefined]) {
      sessions.set(instance || site, await createSession({ dataDir, browserPath, storage, launch }, site, instance));
    }
  }
  const accountHomes = Object.fromEntries(['bilibili', 'douyin'].map(site => [site, {
    available: () => sessions.get(site).snapshot().lastCheck?.signedIn === true,
    fetchPage: () => sessions.get(site).homepage(),
  }]));
  return {
    accountHomes, bilibiliHome: accountHomes.bilibili,
    open(site, view, instance) {
      if (site === 'x' || !siteAccountUrl(site, view, instance)) {
        throw Object.assign(new Error('站点、实例或打开方式无效'), { status: 400 });
      }
      return sessions.get(site === 'peertube' ? instance : site).open(view);
    },
    snapshot() { return Object.fromEntries(Array.from(sessions, ([key, session]) => [key, session.snapshot()])); },
    close() { for (const session of sessions.values()) session.close(); },
  };
}
