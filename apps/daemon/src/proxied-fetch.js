// Fetch-shaped adapter over the direct engine's CONNECT transport.
//
// Node 22's fetch cannot be pointed at a proxy, so daemon traffic that is not
// X (the WatchTogether server, its agent URL) always dialed out directly. On a
// network where the site is only reachable through the proxy that shows up as
// a Cloudflare "Attention Required" page — an HTTP 403 that looks exactly like
// an expired computer-account token. X hosts keep following proxy.scope;
// other hosts go direct first and fall back to the proxy when the direct
// answer is not from the app (network error or an HTML error page), and the
// host is remembered so later requests skip the doomed direct attempt.

import { createTransport } from './http-transport.js';

const X_HOST = /(^|\.)(x\.com|twitter\.com|twimg\.com)$/i;
// YouTube metadata hosts follow the same proxy policy as X: on the networks
// where X needs the proxy, YouTube is equally unreachable directly.
const YT_HOST = /(^|\.)(youtube\.com|youtube-nocookie\.com|youtu\.be|ytimg\.com|ggpht\.com)$/i;
const RESTRICTED_HOST = new RegExp(`${X_HOST.source}|${YT_HOST.source}`, 'i');

function normalizeHeaders(headers) {
  if (!headers) return {};
  if (Array.isArray(headers)) return Object.fromEntries(headers);
  if (typeof headers.get === 'function' && typeof headers.forEach === 'function') {
    const out = {};
    headers.forEach((value, key) => { out[key] = value; });
    return out;
  }
  return { ...headers };
}

// A 4xx/5xx that is not the app's JSON is an edge/filter page, not an answer.
// Retrying those through the proxy is what makes a blocked network work.
function looksBlocked(result) {
  if (result.status < 400) return false;
  const type = String(result.headers['content-type'] || '').toLowerCase();
  return type.includes('text/html');
}

function toResponse(result, url) {
  const headers = result.headers || {};
  return {
    ok: result.ok,
    status: result.status,
    statusText: '',
    url: String(url),
    headers: { get: (name) => headers[String(name).toLowerCase()] ?? null },
    async text() { return result.body; },
    async json() { return JSON.parse(result.body); },
  };
}

export function createProxiedFetch({ config = null, timeoutMs = 20_000, logger = null } = {}) {
  // Server hosts whose direct connection was blocked; the proxy is tried first
  // from then on. A failed proxied attempt puts the host back on direct.
  const proxiedHosts = new Set();

  function request(url, init, proxyUrl) {
    return createTransport({}).request(url, {
      method: init.method || 'GET',
      headers: normalizeHeaders(init.headers),
      body: init.body,
      timeoutMs,
      signal: init.signal || null,
      proxyUrl,
    });
  }

  async function fetchImpl(input, init = {}) {
    const url = input instanceof URL ? input : new URL(String(input));
    const proxyUrl = config?.proxy?.url || '';
    if (!proxyUrl) return toResponse(await request(url, init, ''), url);

    const scope = config?.proxy?.scope === 'all' ? 'all' : 'x-only';
    const host = url.hostname.toLowerCase();
    if (scope === 'all' || RESTRICTED_HOST.test(host)) return toResponse(await request(url, init, proxyUrl), url);

    if (proxiedHosts.has(host)) {
      try {
        return toResponse(await request(url, init, proxyUrl), url);
      } catch (error) {
        proxiedHosts.delete(host);
        if (init.signal?.aborted) throw error;
        logger?.info('站点经代理请求失败，改回直连', { host, message: error?.message });
      }
    }

    let direct;
    try {
      direct = await request(url, init, '');
    } catch (error) {
      if (init.signal?.aborted) throw error;
      const proxied = await request(url, init, proxyUrl);
      proxiedHosts.add(host);
      logger?.info('站点直连失败，已改走代理', { host, message: error?.message });
      return toResponse(proxied, url);
    }
    if (!looksBlocked(direct)) return toResponse(direct, url);

    try {
      const proxied = await request(url, init, proxyUrl);
      if (!looksBlocked(proxied)) {
        proxiedHosts.add(host);
        logger?.info('站点直连被拦截，已改走代理', { host, status: direct.status });
      }
      return toResponse(proxied, url);
    } catch (error) {
      if (init.signal?.aborted) throw error;
      logger?.info('站点直连被拦截且代理不可用', { host, message: error?.message });
      return toResponse(direct, url);
    }
  }

  return fetchImpl;
}
