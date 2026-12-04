import { spawn } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';

import { connectPipe, findBrowserPath } from './cdp-client.js';

const COMMAND_TIMEOUT = { timeoutMs: 4_000 };

function proxyArguments(proxyUrl, network) {
  if (!proxyUrl) return network === 'direct' ? ['--no-proxy-server'] : [];
  const proxy = new URL(proxyUrl);
  if (proxy.username || proxy.password) {
    throw new Error('Chrome／Edge 模式暂不支持带账号密码的代理，请将列表读取方式切到「读取网页 HTML」。');
  }
  if (['socks5:', 'socks5h:', 'socks:'].includes(proxy.protocol)) {
    return ['--proxy-server=socks5://' + proxy.hostname + ':' + (proxy.port || '1080')];
  }
  if (proxy.protocol !== 'http:' && proxy.protocol !== 'https:') throw new Error('浏览器不支持此代理协议。');
  return ['--proxy-server=' + proxy.origin];
}

function collectLinks(origins, linkSelector, nextSelector) {
  if (!origins.includes(location.origin)) return null;
  const links = [];
  for (const anchor of document.querySelectorAll(linkSelector)) {
    const href = anchor.getAttribute('href');
    if (!href || href.length > 1_024) continue;
    links.push({
      href,
      title: anchor.getAttribute('title')?.slice(0, 160),
      text: anchor.textContent?.trim().slice(0, 160),
      alt: anchor.querySelector('img')?.getAttribute('alt')?.slice(0, 160),
    });
    if (links.length >= 600) break;
  }
  return {
    page: location.href,
    complete: document.readyState === 'complete',
    verification: !!document.querySelector('#challenge-form, #cf-challenge-running, script[src*="/cdn-cgi/challenge-platform/"]'),
    links,
    nextHref: document.querySelector(nextSelector)?.getAttribute('href')?.slice(0, 1_025),
  };
}

export function createHLSCatalogBrowser({ dataDir, browserPath, launch = spawn }) {
  let browser;
  let busy = false;
  let stopped = false;
  let tab;
  let launchKey;

  async function closeBrowser() {
    if (!browser || browser.closed) return;
    await browser.send('Browser.close', {}, '', COMMAND_TIMEOUT).catch(() => {});
    browser.close();
  }

  async function connect(proxyArgs) {
    const key = proxyArgs.join(' ');
    if (browser && !browser.closed) {
      if (key === launchKey) return browser;
      await closeBrowser();
    }
    const executable = findBrowserPath(browserPath());
    if (!executable) throw new Error('电脑端找不到 Chrome 或 Edge，请先安装浏览器或配置浏览器路径。');
    await mkdir(dataDir, { recursive: true });
    if (stopped) throw new Error('电脑端服务正在关闭。');

    const child = launch(executable, [
      '--remote-debugging-pipe',
      '--user-data-dir=' + dataDir,
      '--no-first-run',
      '--no-default-browser-check',
      ...proxyArgs,
      'about:blank',
    ], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
    browser = connectPipe(child);
    launchKey = key;
    tab = undefined;
    return browser;
  }

  async function loadList(url, profile, proxyUrl = '') {
    if (stopped) throw new Error('电脑端服务正在关闭。');
    if (busy) throw new Error('电脑端浏览器正在读取另一张列表，请稍后重试。');
    busy = true;
    try {
      const connection = await connect(proxyArguments(proxyUrl, profile.network));
      const send = (method, params = {}, session = '') =>
        connection.send(method, params, session, COMMAND_TIMEOUT);
      if (tab) {
        const { targetInfos } = await send('Target.getTargets');
        if (!targetInfos.some(target => target.targetId === tab.targetId)) tab = undefined;
      }
      if (!tab) {
        const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
        const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
        tab = { targetId, sessionId };
      }

      const { sessionId } = tab;
      let previousLoader;
      if (tab.requested !== url.href) {
        const { frameTree } = await send('Page.getFrameTree', {}, sessionId);
        previousLoader = frameTree.frame.loaderId;
        const result = await send('Page.navigate', { url: url.href }, sessionId);
        if (result.errorText) throw new Error('电脑端浏览器无法打开列表页（' + result.errorText + '）。');
        if (!result.loaderId) previousLoader = undefined;
        tab.requested = url.href;
      }

      const origins = [...profile.pageHosts].map(host => 'https://' + host);
      const selectors = [origins, profile.catalog.linkSelector, profile.catalog.nextSelector];
      const expression = '(' + collectLinks.toString() + ')(...' + JSON.stringify(selectors) + ')';
      const deadline = Date.now() + 8_000;
      let snapshot;
      let context;
      while (Date.now() < deadline && !stopped) {
        const { frameTree: { frame } } = await send('Page.getFrameTree', {}, sessionId);
        if (frame.loaderId !== previousLoader && origins.some(origin => frame.url.startsWith(origin + '/'))) {
          if (context?.loaderId !== frame.loaderId) {
            const { executionContextId } = await send('Page.createIsolatedWorld', { frameId: frame.id }, sessionId);
            context = { id: executionContextId, loaderId: frame.loaderId };
          }
          const result = await send('Runtime.evaluate', { expression, contextId: context.id, returnByValue: true }, sessionId)
            .catch(error => {
              if (error.code !== 'browser_cdp_error' || !/context/i.test(error.message)) throw error;
              context = undefined;
              return null;
            });
          if (!result) {
            snapshot = undefined;
            continue;
          }
          if (result.exceptionDetails) throw new Error('浏览器无法执行列表选择器，请检查 CSS 选择器。');
          snapshot = result.result?.value;
          if (snapshot?.links.length) return snapshot;
        } else {
          snapshot = undefined;
        }
        await delay(350);
      }
      if (snapshot?.verification) throw new Error('请在 daemon 电脑上打开的浏览器窗口完成站点验证，然后重新预览。');
      if (snapshot?.complete) return snapshot;
      throw new Error('浏览器尚未加载列表。请在 daemon 电脑上确认网页已打开，再试一次。');
    } catch (error) {
      if (browser?.closed) throw new Error('电脑端浏览器窗口已关闭，请重新预览。', { cause: error });
      if (error.code === 'browser_timeout' || error.code === 'browser_cdp_error') {
        throw new Error('电脑端浏览器未能读取列表。请确认列表页已加载，再试一次。', { cause: error });
      }
      throw error;
    } finally {
      busy = false;
    }
  }

  async function close() {
    stopped = true;
    await closeBrowser();
  }

  return { loadList, close };
}
