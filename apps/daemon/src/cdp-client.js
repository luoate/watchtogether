// Minimal Chrome DevTools Protocol client.
//
// The daemon reuses the Edge/Chrome already installed on the machine instead of
// shipping its own Chromium. This module finds the executable, launches it with
// a throw-away profile and a DevTools port, and speaks CDP over the browser
// WebSocket (Node 22 has a global WebSocket).

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { XError } from './x-errors.js';

export function candidateBrowserPaths({
  platform = process.platform,
  env = process.env,
  home = os.homedir(),
} = {}) {
  const candidates = [];
  // Preference order is Chrome → Edge → Brave, and it is applied across all
  // install roots rather than per root, so Chrome in one directory still wins
  // over Edge in another.
  if (platform === 'win32') {
    const roots = [env.PROGRAMFILES, env['PROGRAMFILES(X86)'], env.LOCALAPPDATA].filter(Boolean);
    const installs = [
      ['Google', 'Chrome', 'Application', 'chrome.exe'],
      ['Microsoft', 'Edge', 'Application', 'msedge.exe'],
      ['BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'],
    ];
    for (const install of installs) {
      for (const root of roots) candidates.push(path.join(root, ...install));
    }
  } else if (platform === 'darwin') {
    candidates.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
    );
  } else {
    candidates.push(
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/microsoft-edge',
      '/usr/bin/microsoft-edge-stable',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/snap/bin/chromium',
    );
  }
  return [...new Set(candidates)];
}

export function findBrowserPath(configured = '') {
  if (configured) {
    try {
      if (fs.statSync(configured).isFile()) return configured;
    } catch {
      // Fall through to detection.
    }
  }
  return candidateBrowserPaths().find((candidate) => {
    try {
      return fs.statSync(candidate).isFile();
    } catch {
      return false;
    }
  }) || '';
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function launchArgs({
  headless,
  userDataDir,
  proxyUrl,
  width,
  height,
  extraArgs = [],
}) {
  const args = [
    '--remote-debugging-port=0',
    '--remote-allow-origins=*',
    `--user-data-dir=${userDataDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--disable-sync',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-features=Translate,MediaRouter,OptimizationHints,CalculateNativeWinOcclusion',
    '--password-store=basic',
    '--mute-audio',
    `--window-size=${width},${height}`,
    // Without this the browser reports navigator.webdriver === true, and
    // Google's sign-in flow refuses to proceed in an automated browser.
    '--disable-blink-features=AutomationControlled',
  ];
  if (headless) args.push('--headless=new', '--disable-gpu');
  if (proxyUrl) args.push(`--proxy-server=${proxyUrl}`);
  for (const extra of extraArgs) args.push(String(extra));
  return args;
}

function spawnBrowser(executablePath, args, logger) {
  const child = spawn(executablePath, [...args, 'about:blank'], {
    stdio: ['ignore', 'ignore', 'pipe'],
    windowsHide: true,
    detached: process.platform !== 'win32',
  });
  child.stderr?.setEncoding?.('utf8');
  return child;
}

function waitForDevToolsUrl(child, timeoutMs) {
  return new Promise((resolve, reject) => {
    let buffer = '';
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(value);
    };
    const onData = (chunk) => {
      buffer += chunk;
      const match = buffer.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (match) finish(null, match[1]);
    };
    const timer = setTimeout(() => {
      finish(new XError('browser_launch_failed', `浏览器未在 ${timeoutMs}ms 内启动 DevTools`));
    }, timeoutMs);
    child.stderr?.on('data', onData);
    child.once('error', (error) => finish(new XError('browser_missing', `无法启动浏览器：${error.message}`)));
    child.once('exit', (code, signal) => {
      finish(new XError(
        'browser_launch_failed',
        `浏览器提前退出（code=${code ?? ''}${signal ? `, ${signal}` : ''}）${buffer ? `：${buffer.slice(-300)}` : ''}`,
      ));
    });
    // A port was already printed before the listener attached.
    if (buffer) onData('');
    child.__wtStderr = () => buffer;
  });
}

export async function launchBrowser({
  executablePath,
  headless = true,
  userDataDir,
  proxyUrl = '',
  width = 1280,
  height = 900,
  extraArgs = [],
  timeoutMs = 25_000,
  logger = null,
} = {}) {
  if (!executablePath) {
    throw new XError('browser_missing', '没有找到可用的 Chrome/Edge，请在配置里填写 browserPath');
  }
  fs.mkdirSync(userDataDir, { recursive: true });

  const attempts = headless ? [true, false] : [false];
  let lastError = null;
  for (const useHeadless of attempts) {
    const args = launchArgs({
      headless: useHeadless,
      userDataDir,
      proxyUrl,
      width,
      height,
      extraArgs,
    });
    const child = spawnBrowser(executablePath, args, logger);
    try {
      const wsUrl = await waitForDevToolsUrl(child, timeoutMs);
      logger?.debug('browser launched', { headless: useHeadless, pid: child.pid });
      return { wsUrl, child, headless: useHeadless };
    } catch (error) {
      lastError = error;
      await killTree(child);
      // Only an old browser without --headless=new should be retried without it.
      if (!useHeadless || !/headless|exit|DevTools/i.test(String(error?.message || ''))) break;
      logger?.warn('headless launch failed, retrying without headless', { message: error?.message });
    }
  }
  throw lastError || new XError('browser_launch_failed', '无法启动浏览器');
}

export function killTree(child) {
  return new Promise((resolve) => {
    if (!child || child.exitCode !== null) {
      resolve();
      return;
    }
    if (process.platform === 'win32') {
      const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      killer.once('exit', () => resolve());
      killer.once('error', () => {
        try {
          child.kill();
        } catch {
          // Ignore.
        }
        resolve();
      });
      return;
    }
    try {
      process.kill(-child.pid, 'SIGTERM');
    } catch {
      try {
        child.kill('SIGTERM');
      } catch {
        // Ignore.
      }
    }
    const timer = setTimeout(resolve, 1500);
    timer.unref?.();
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

export class CdpConnection {
  constructor(socket) {
    this.socket = socket;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Set();
    this.closed = false;
    socket.onmessage = (event) => this.handleMessage(event.data);
    socket.onclose = () => this.handleClose();
    socket.onerror = () => this.handleClose();
  }

  static async connect(wsUrl, { timeoutMs = 15_000 } = {}) {
    const socket = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        cleanup();
        try {
          socket.close();
        } catch {
          // Ignore.
        }
        reject(new XError('browser_connect_failed', '连接浏览器 DevTools 超时'));
      }, timeoutMs);
      const cleanup = () => {
        clearTimeout(timer);
        socket.removeEventListener?.('open', onOpen);
        socket.removeEventListener?.('error', onError);
      };
      const onOpen = () => {
        cleanup();
        resolve();
      };
      const onError = () => {
        cleanup();
        reject(new XError('browser_connect_failed', '无法连接浏览器 DevTools'));
      };
      socket.addEventListener('open', onOpen);
      socket.addEventListener('error', onError);
    });
    return new CdpConnection(socket);
  }

  handleMessage(raw) {
    let message;
    try {
      message = JSON.parse(raw);
    } catch {
      return;
    }
    if (message.id) {
      const entry = this.pending.get(message.id);
      if (!entry) return;
      this.pending.delete(message.id);
      clearTimeout(entry.timer);
      if (message.error) {
        entry.reject(new XError('browser_cdp_error', `${entry.method}: ${message.error.message}`, {
          status: 0,
        }));
      } else {
        entry.resolve(message.result || {});
      }
      return;
    }
    for (const listener of [...this.listeners]) {
      try {
        listener(message);
      } catch {
        // Listener errors must not break the socket.
      }
    }
  }

  handleClose() {
    if (this.closed) return;
    this.closed = true;
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(new XError('browser_closed', '浏览器连接已关闭'));
    }
    this.pending.clear();
  }

  on(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  send(method, params = {}, sessionId = '', { timeoutMs = 30_000 } = {}) {
    if (this.closed) return Promise.reject(new XError('browser_closed', '浏览器连接已关闭'));
    const id = this.nextId++;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new XError('browser_timeout', `${method} 超时`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, method, timer });
      try {
        this.socket.send(JSON.stringify(payload));
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new XError('browser_closed', error?.message || '发送 CDP 命令失败'));
      }
    });
  }

  close() {
    this.closed = true;
    try {
      this.socket.close();
    } catch {
      // Ignore.
    }
  }
}

export function connectPipe(child) {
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

// Chromium's headless build reports "HeadlessChrome/x.y.z.w" in the UA string,
// which x.com rejects with 403. Build a desktop UA from the browser's real
// version so the UA string and the client hints agree.
export function desktopUserAgent(product, platform = process.platform) {
  const match = /Chrome\/([\d.]+)/.exec(String(product || ''));
  if (!match) return '';
  const version = match[1];
  // Real Chrome reduces the UA string version (e.g. 158.0.0.0) and reports the
  // full build through client hints only.
  const major = version.split('.')[0];
  const os = platform === 'win32'
    ? 'Windows NT 10.0; Win64; x64'
    : platform === 'darwin'
      ? 'Macintosh; Intel Mac OS X 10_15_7'
      : 'X11; Linux x86_64';
  return `Mozilla/5.0 (${os}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
}

export function userAgentMetadata(product) {
  const match = /Chrome\/([\d.]+)/.exec(String(product || ''));
  if (!match) return null;
  const fullVersion = match[1];
  const major = fullVersion.split('.')[0];
  return {
    brands: [
      { brand: 'Google Chrome', version: major },
      { brand: 'Chromium', version: major },
      { brand: 'Not.A/Brand', version: '24' },
    ],
    fullVersion,
    platform: 'Windows',
    platformVersion: '10.0.0',
    architecture: 'x86',
    model: '',
    mobile: false,
  };
}

export class CdpBrowser {
  constructor({ connection, child, logger = null }) {
    this.connection = connection;
    this.child = child;
    this.logger = logger;
    this.closed = false;
    this.product = '';
    this.userAgent = '';
    this.userAgentMetadata = null;
  }

  static async launch(options) {
    const { wsUrl, child } = await launchBrowser(options);
    const connection = await CdpConnection.connect(wsUrl);
    const browser = new CdpBrowser({ connection, child, logger: options.logger });
    try {
      const version = await connection.send('Browser.getVersion', {}, '', { timeoutMs: 5000 });
      browser.product = String(version.product || '');
      browser.userAgent = options.desktopUserAgent === false
        ? ''
        : desktopUserAgent(browser.product);
      browser.userAgentMetadata = browser.userAgent ? userAgentMetadata(browser.product) : null;
    } catch {
      // An old browser without Browser.getVersion still works with its own UA.
    }
    return browser;
  }

  async openPage({ url = 'about:blank', width = 0, height = 0 } = {}) {
    const { targetId } = await this.connection.send('Target.createTarget', {
      url: 'about:blank',
      ...(width && height ? { width, height } : {}),
    });
    const { sessionId } = await this.connection.send('Target.attachToTarget', {
      targetId,
      flatten: true,
    });
    await this.connection.send('Page.enable', {}, sessionId);
    await this.connection.send('Runtime.enable', {}, sessionId);
    await this.connection.send('Network.enable', {}, sessionId);
    if (this.userAgent) {
      const params = { userAgent: this.userAgent, acceptLanguage: 'en-US,en' };
      if (this.userAgentMetadata) params.userAgentMetadata = this.userAgentMetadata;
      await this.connection.send('Emulation.setUserAgentOverride', params, sessionId);
    }
    const page = { targetId, sessionId, url: 'about:blank' };
    if (url && url !== 'about:blank') await this.navigate(page, url);
    return page;
  }

  async navigate(page, url, { timeoutMs = 35_000 } = {}) {
    const result = await this.connection.send('Page.navigate', { url }, page.sessionId);
    if (result.errorText) {
      throw new XError('browser_navigation_failed', `打开页面失败：${result.errorText}`);
    }
    page.url = url;
    await this.waitFor(page, 'document.readyState === "complete"', timeoutMs);
    return page;
  }

  async evaluate(page, expression, {
    awaitPromise = false,
    timeoutMs = 30_000,
    returnByValue = true,
  } = {}) {
    const result = await this.connection.send('Runtime.evaluate', {
      expression,
      awaitPromise,
      returnByValue,
      userGesture: false,
    }, page.sessionId, { timeoutMs });
    if (result.exceptionDetails) {
      const description = result.exceptionDetails.exception?.description
        || result.exceptionDetails.text
        || '页面脚本执行失败';
      throw new XError('browser_eval_failed', String(description).slice(0, 400));
    }
    return result.result?.value;
  }

  async waitFor(page, expression, timeoutMs = 20_000, intervalMs = 250) {
    const deadline = Date.now() + timeoutMs;
    let lastError = null;
    while (Date.now() < deadline) {
      try {
        const value = await this.evaluate(page, expression, { timeoutMs: 5000 });
        if (value) return value;
      } catch (error) {
        lastError = error;
      }
      await delay(intervalMs);
    }
    throw lastError || new XError('browser_timeout', '等待页面条件超时');
  }

  async getCookies({ domains = [] } = {}) {
    const { cookies } = await this.connection.send('Storage.getCookies', {}, '', { timeoutMs: 10_000 });
    const list = Array.isArray(cookies) ? cookies : [];
    if (!domains.length) return list;
    return list.filter((cookie) => domains.some((domain) => {
      const value = String(cookie?.domain || '').replace(/^\./, '').toLowerCase();
      return value === domain || value.endsWith(`.${domain}`);
    }));
  }

  async setCookies(cookies) {
    if (!Array.isArray(cookies) || !cookies.length) return 0;
    await this.connection.send('Storage.setCookies', { cookies }, '', { timeoutMs: 15_000 });
    return cookies.length;
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    this.connection.close();
    await killTree(this.child);
    this.logger?.debug('browser closed');
  }
}
