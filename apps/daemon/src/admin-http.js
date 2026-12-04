// Loopback-only control console.
//
// The daemon holds the computer token, room keys and X cookies, so this HTTP
// server is deliberately narrow: it binds to 127.0.0.1, rejects any Host that
// is not a loopback name (DNS rebinding), rejects writes whose Origin is not
// the console itself, and requires JSON bodies so a cross-site form post
// cannot trigger an action.

import http from 'node:http';
import { COMPUTER_SETTINGS_MAX_BYTES } from '@wt/shared';

import { adminPage } from './admin-page.js';
import { readRecentLogs } from './logs.js';
import { STREAMING_CONFIG_LIMIT } from './direct-hls.js';

const MAX_BODY_BYTES = 64 * 1024;

const LOOPBACK_NAMES = new Set(['127.0.0.1', 'localhost', '::1']);

export function hostAllowed(hostHeader, port) {
  const value = String(hostHeader || '').trim().toLowerCase();
  if (!value) return false;
  let name = value;
  let valuePort = '';
  if (value.startsWith('[')) {
    const end = value.indexOf(']');
    if (end === -1) return false;
    name = value.slice(1, end);
    valuePort = value.slice(end + 1).replace(/^:/, '');
  } else if (value.split(':').length === 2) {
    [name, valuePort] = value.split(':');
  }
  if (!LOOPBACK_NAMES.has(name)) return false;
  return !valuePort || Number(valuePort) === Number(port);
}

export function originAllowed(origin, port) {
  const value = String(origin || '').trim();
  if (!value) return true; // Non-browser clients (curl, the CLI) send no Origin.
  let url;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== 'http:') return false;
  if (!LOOPBACK_NAMES.has(url.hostname.toLowerCase())) return false;
  return !url.port || Number(url.port) === Number(port);
}

function sendJson(res, status, data) {
  const body = `${JSON.stringify(data)}\n`;
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  });
  res.end(body);
}

function sendHtml(res, body) {
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src 'none'; base-uri 'none'; form-action 'none'",
  });
  res.end(body);
}

function readBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    req.on('data', (chunk) => {
      if (tooLarge) return;
      size += chunk.length;
      if (size > maxBytes) {
        // Keep draining so the client receives the 413 instead of a reset.
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooLarge) {
        reject(Object.assign(new Error('请求内容过大'), { status: 413 }));
        return;
      }
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', reject);
  });
}

async function readJsonBody(req, maxBytes = MAX_BODY_BYTES) {
  const type = String(req.headers['content-type'] || '').toLowerCase();
  if (!type.startsWith('application/json')) {
    throw Object.assign(new Error('写操作需要 Content-Type: application/json'), { status: 415 });
  }
  const text = await readBody(req, maxBytes);
  if (!text.trim()) return {};
  try {
    const value = JSON.parse(text);
    return value && typeof value === 'object' ? value : {};
  } catch {
    throw Object.assign(new Error('请求体不是合法 JSON'), { status: 400 });
  }
}

/**
 * @param {{
 *   config: object,
 *   logger?: object,
 *   dataDir: string,
 *   port?: number,
 *   host?: string,
 *   now?: () => number,
 *   actions?: object,
 *   state?: () => Promise<object>|object,
 * }} options
 */
export async function startAdminServer({
  config,
  logger = null,
  dataDir = '',
  port = config?.adminHttp?.port ?? 4319,
  host = config?.adminHttp?.host ?? '127.0.0.1',
  now = Date.now,
  actions = {},
  state = async () => ({}),
} = {}) {
  if (!LOOPBACK_NAMES.has(String(host))) {
    throw new Error(`本地控制台只能监听回环地址，收到 ${host}`);
  }
  const page = adminPage();

  const server = http.createServer((req, res) => {
    handle(req, res).catch((error) => {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      const status = Number(error?.status) || 500;
      if (status >= 500) {
        logger?.warn('本地控制台请求失败', {
          method: req.method,
          url: req.url,
          message: String(error?.message || error).slice(0, 200),
        });
      }
      sendJson(res, status, { error: String(error?.message || error), code: error?.code || '' });
    });
  });

  async function handle(req, res) {
    if (!hostAllowed(req.headers.host, actualPort)) {
      sendJson(res, 403, { error: '仅允许本机访问' });
      return;
    }
    const url = new URL(req.url || '/', `http://${req.headers.host}`);
    const pathName = url.pathname;
    const isWrite = req.method !== 'GET' && req.method !== 'HEAD';
    if (isWrite && !originAllowed(req.headers.origin, actualPort)) {
      sendJson(res, 403, { error: '跨站请求已拒绝' });
      return;
    }

    if (req.method === 'GET' && pathName === '/') return sendHtml(res, page);

    if (req.method === 'GET' && pathName === '/api/state') {
      return sendJson(res, 200, await state());
    }

    if (req.method === 'GET' && pathName === '/api/logs') {
      const lines = Number(url.searchParams.get('lines')) || 100;
      return sendJson(res, 200, readRecentLogs(dataDir, { lines }));
    }

    if (req.method === 'GET' && pathName === '/api/sites/auth') {
      if (!actions.getSiteAuth) return sendJson(res, 501, { error: '站点登录态接口不可用' });
      return sendJson(res, 200, await actions.getSiteAuth());
    }

    if (req.method === 'POST' && pathName === '/api/sites/verify-all') {
      await readJsonBody(req, 1024);
      if (!actions.verifyAllSites) return sendJson(res, 501, { error: '批量核验接口不可用' });
      return sendJson(res, 200, await actions.verifyAllSites());
    }

    const siteAuthAction = /^\/api\/sites\/([a-z]+)\/(login|verify|logout)$/.exec(pathName);
    if (siteAuthAction && req.method === 'POST') {
      const [, site, op] = siteAuthAction;
      const body = await readJsonBody(req, 1024);
      const map = { login: actions.siteLogin, verify: actions.siteVerify, logout: actions.siteLogout };
      const fn = map[op];
      if (!fn) return sendJson(res, 501, { error: '站点登录态操作不可用' });
      return sendJson(res, 200, await fn(site, body));
    }

    const siteWindow = /^\/api\/site-window\/([a-z]+)$/.exec(pathName);
    if (siteWindow && req.method === 'POST') {
      const { view, instance } = await readJsonBody(req, 1024);
      if (!actions.openSite) return sendJson(res, 501, { error: '站点窗口不可用' });
      return sendJson(res, 200, await actions.openSite(siteWindow[1], view, instance));
    }
    const siteAccess = /^\/api\/site-access\/(twitch|vimeo)$/.exec(pathName);
    if (siteAccess && req.method === 'GET') {
      if (!actions.getSiteAccess) return sendJson(res, 501, { error: '本机授权接口不可用' });
      return sendJson(res, 200, await actions.getSiteAccess(siteAccess[1]));
    }
    if (siteAccess && req.method === 'PUT') {
      if (!actions.saveSiteAccess) return sendJson(res, 501, { error: '本机授权接口不可用' });
      const input = await readJsonBody(req, 4096);
      try { return sendJson(res, 200, await actions.saveSiteAccess(siteAccess[1], input)); }
      catch (error) { return sendJson(res, 400, { error: error.message }); }
    }

    if (req.method === 'GET' && pathName === '/api/settings') {
      if (!actions.getSettings) return sendJson(res, 501, { error: '设置接口不可用' });
      const value = await actions.getSettings();
      const settings = value?.settings || value || {};
      const defaults = value?.defaults || (actions.getDefaults ? await actions.getDefaults() : null);
      return sendJson(res, 200, { settings, defaults, writable: value?.writable !== false });
    }

    if (req.method === 'GET' && pathName === '/api/config') {
      if (!actions.getConfig) return sendJson(res, 501, { error: '本机配置接口不可用' });
      return sendJson(res, 200, await actions.getConfig());
    }

    if (req.method === 'GET' && pathName === '/api/streaming') {
      if (!actions.getStreaming) return sendJson(res, 501, { error: 'HLS 站点配置不可用' });
      return sendJson(res, 200, await actions.getStreaming());
    }
    if (req.method === 'PUT' && pathName === '/api/streaming') {
      if (!actions.saveStreaming) return sendJson(res, 501, { error: 'HLS 站点配置不可用' });
      const body = await readJsonBody(req, STREAMING_CONFIG_LIMIT);
      return sendJson(res, 200, await actions.saveStreaming(body));
    }
    if (req.method === 'POST' && pathName === '/api/streaming/preview') {
      if (!actions.previewStreaming) return sendJson(res, 501, { error: 'HLS 列表预览不可用' });
      const body = await readJsonBody(req, STREAMING_CONFIG_LIMIT);
      try { return sendJson(res, 200, await actions.previewStreaming(body)); }
      catch (error) { return sendJson(res, error.status || 422, { error: error.message }); }
    }

    if (req.method === 'PUT' && pathName === '/api/config') {
      const body = await readJsonBody(req);
      if (!actions.saveConfig) return sendJson(res, 501, { error: '本机配置接口不可用' });
      return sendJson(res, 200, { ok: true, ...(await actions.saveConfig(body)) });
    }

    if (req.method === 'POST' && pathName === '/api/config/reset') {
      await readJsonBody(req);
      if (!actions.resetConfig) return sendJson(res, 501, { error: '本机配置接口不可用' });
      return sendJson(res, 200, { ok: true, ...(await actions.resetConfig()) });
    }

    if (req.method === 'POST' && pathName === '/api/reconnect') {
      await readJsonBody(req);
      if (!actions.reconnect) return sendJson(res, 501, { error: '重连接口不可用' });
      const value = await actions.reconnect();
      return sendJson(res, 200, { ok: true, ...(value || {}) });
    }

    if (req.method === 'POST' && pathName === '/api/x/login') {
      await readJsonBody(req);
      if (!actions.loginX) return sendJson(res, 501, { error: '登录接口不可用' });
      return sendJson(res, 200, await actions.loginX());
    }

    if (req.method === 'POST' && pathName === '/api/x/cookie') {
      const body = await readJsonBody(req);
      if (!actions.importCookies) return sendJson(res, 501, { error: 'Cookie 接口不可用' });
      const text = String(body.text || '');
      if (!text.trim()) return sendJson(res, 400, { error: 'Cookie 内容为空' });
      return sendJson(res, 200, actions.importCookies(text));
    }

    if (req.method === 'POST' && pathName === '/api/x/test') {
      await readJsonBody(req);
      if (!actions.testX) return sendJson(res, 501, { error: '测试接口不可用' });
      return sendJson(res, 200, await actions.testX());
    }

    if (req.method === 'POST' && pathName === '/api/youtube/test') {
      const body = await readJsonBody(req);
      if (!actions.testYouTube) return sendJson(res, 501, { error: 'YouTube 测试接口不可用' });
      return sendJson(res, 200, await actions.testYouTube(body));
    }

    if (req.method === 'POST' && pathName === '/api/x/direct') {
      await readJsonBody(req);
      if (!actions.switchDirect) return sendJson(res, 501, { error: '引擎接口不可用' });
      return sendJson(res, 200, await actions.switchDirect());
    }

    // `wt-daemon stop` arrives here. The action only schedules the shutdown:
    // the reply has to flush before the console closes.
    if (req.method === 'POST' && pathName === '/api/shutdown') {
      await readJsonBody(req);
      if (!actions.shutdown) return sendJson(res, 501, { error: '停止接口不可用' });
      const value = await actions.shutdown();
      return sendJson(res, 200, { ok: true, ...(value || {}) });
    }

    if (req.method === 'PUT' && pathName === '/api/settings') {
      const body = await readJsonBody(req, COMPUTER_SETTINGS_MAX_BYTES);
      if (!actions.saveSettings) return sendJson(res, 501, { error: '设置接口不可用' });
      const settings = await actions.saveSettings(body);
      return sendJson(res, 200, { ok: true, settings });
    }

    if (req.method === 'POST' && pathName === '/api/settings/reset') {
      const body = await readJsonBody(req);
      if (!actions.resetSettings) return sendJson(res, 501, { error: '设置接口不可用' });
      const settings = await actions.resetSettings({ keepTopics: body.keepTopics !== false });
      return sendJson(res, 200, { ok: true, settings });
    }

    sendJson(res, 404, { error: '未找到该接口' });
  }

  let actualPort = Number(port);
  await new Promise((resolve, reject) => {
    server.once('error', (error) => {
      if (error?.code === 'EADDRINUSE') {
        reject(new Error(`端口 ${host}:${port} 已被占用，请关闭重复的 wt-daemon 或修改 adminHttp.port`));
        return;
      }
      reject(error);
    });
    server.listen(actualPort, host, () => {
      actualPort = server.address().port;
      resolve();
    });
  });

  const address = server.address();
  const url = `http://${host}:${address.port}`;
  logger?.info('本地控制台已启动', { url });

  return {
    server,
    url,
    port: address.port,
    async close() {
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}
