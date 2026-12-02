// One-time X login helper.
//
// Opens a visible Edge/Chrome window with a private profile, waits for the user
// to finish logging in to x.com, writes the full cookie set to the daemon's
// jar, verifies the session once, and closes the window again.

import path from 'node:path';

import { CdpBrowser, findBrowserPath } from './cdp-client.js';
import { effectiveSiteProxy } from './config.js';
import { XError } from './x-errors.js';

const LOGIN_URL = 'https://x.com/i/flow/login';
const POLL_MS = 1000;

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function findCookie(list, name) {
  return (Array.isArray(list) ? list : []).find((cookie) => cookie?.name === name && cookie?.value);
}

export async function runLoginHelper({
  config,
  cookies,
  dataDir,
  logger = null,
  timeoutMs = 5 * 60 * 1000,
  url = LOGIN_URL,
  onStatus = null,
} = {}) {
  const executablePath = findBrowserPath(config.x.browserPath);
  if (!executablePath) {
    throw new XError('browser_missing', '没有找到 Chrome/Edge，无法弹出登录窗口');
  }

  const profileDir = path.join(dataDir, 'browser-login-profile');
  const browser = await CdpBrowser.launch({
    executablePath,
    headless: false,
    userDataDir: profileDir,
    proxyUrl: effectiveSiteProxy(config, 'x'),
    width: 520,
    height: 820,
    // Keep the browser's own UA: Google refuses sign-in when the UA string and
    // the client hints do not agree.
    desktopUserAgent: false,
    timeoutMs: 25_000,
    logger,
  });

  let page = null;
  try {
    await browser.setCookies(cookies.toCdpCookies());
    page = await browser.openPage({ url });
    onStatus?.('已打开浏览器，请在窗口中登录 X（完成后会自动关闭）');

    const deadline = Date.now() + Math.max(30_000, timeoutMs);
    let found = null;
    while (Date.now() < deadline) {
      const list = await browser.getCookies({ domains: ['x.com', 'twitter.com'] });
      const authToken = findCookie(list, 'auth_token');
      const ct0 = findCookie(list, 'ct0');
      if (authToken && ct0) {
        found = list;
        break;
      }
      await delay(POLL_MS);
    }

    if (!found) {
      throw new XError('login_timeout', `等待登录超时（${Math.round(timeoutMs / 1000)} 秒），未检测到 auth_token/ct0`);
    }

    const count = cookies.mergeCdpCookies(found);
    cookies.flushSync();
    onStatus?.(`已获取 ${count} 个 Cookie，正在验证登录态…`);

    let verified = false;
    try {
      await browser.navigate(page, 'https://x.com/home', { timeoutMs: 30_000 });
      await delay(3000);
      verified = await browser.evaluate(
        page,
        `Boolean(document.querySelector('[data-testid="SideNav_AccountSwitcher_Button"]')
          || document.querySelector('[data-testid="AppTabBar_Profile_Link"]'))`,
        { timeoutMs: 8000 },
      ).catch(() => false);
      if (!verified) {
        // x.com keeps moving the account button; landing on the home page
        // instead of the login flow is still a clear signed-in signal.
        const currentUrl = await browser.evaluate(page, 'location.href', { timeoutMs: 5000 })
          .catch(() => '');
        verified = /^https:\/\/x\.com\/(home\/?)?(\?|$)/.test(String(currentUrl || ''));
      }
    } catch {
      verified = false;
    }

    if (!verified) {
      onStatus?.('Cookie 已保存，但未能确认已登录；请运行 wt-daemon test-x 检查');
    }

    return {
      ok: true,
      verified,
      cookies: count,
      screenName: '',
      login: cookies.hasLogin(),
      profileDir,
    };
  } finally {
    if (page) {
      await browser.getCookies({ domains: ['x.com', 'twitter.com'] })
        .then((list) => {
          if (findCookie(list, 'auth_token')) {
            cookies.mergeCdpCookies(list);
            cookies.flushSync();
          }
        })
        .catch(() => {});
    }
    await browser.close().catch(() => {});
  }
}
