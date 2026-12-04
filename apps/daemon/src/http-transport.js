// HTTPS transport for the direct X engine.
//
// Node's global fetch cannot use a proxy without adding a dependency, so this
// module speaks HTTP/1.1 over node:https directly and supports HTTP(S) CONNECT
// tunnels and SOCKS5. It returns a small response object; redirects are handled
// by the caller so cookies can be replayed for every hop.

import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import zlib from 'node:zlib';

import { XError } from './x-errors.js';

function networkError(code, message, cause) {
  const error = new XError(code, message, { cause });
  return error;
}

function abortError() {
  const error = new Error('This operation was aborted');
  error.name = 'AbortError';
  error.code = 'ABORT_ERR';
  return error;
}

function normalizeHeaders(headers) {
  const out = {};
  for (const [key, value] of Object.entries(headers || {})) {
    if (value === undefined) continue;
    out[key.toLowerCase()] = value;
  }
  return out;
}

function decompress(buffer, encoding, maxResponseBytes) {
  if (!buffer.length) return '';
  const value = String(encoding || '').toLowerCase().trim();
  const options = maxResponseBytes === undefined ? undefined : { maxOutputLength: maxResponseBytes };
  try {
    if (value === 'gzip' || value === 'x-gzip') return zlib.gunzipSync(buffer, options).toString('utf8');
    if (value === 'deflate') return zlib.inflateSync(buffer, options).toString('utf8');
    if (value === 'br') return zlib.brotliDecompressSync(buffer, options).toString('utf8');
  } catch (error) {
    if (error.code === 'ERR_BUFFER_TOO_LARGE') throw networkError('response_too_large', '响应超过大小上限', error);
    // Fall through: some servers label an already-decoded body.
  }
  return buffer.toString('utf8');
}

function targetPort(url) {
  if (url.port) return Number(url.port);
  return url.protocol === 'https:' ? 443 : 80;
}

function tunnelSocket(proxyUrl, host, port, timeoutMs, signal) {
  const proxy = new URL(proxyUrl);
  const proxyPort = Number(proxy.port) || (proxy.protocol === 'https:' ? 443 : 80);
  const lib = proxy.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    const options = {
      host: proxy.hostname,
      port: proxyPort,
      method: 'CONNECT',
      path: `${host}:${port}`,
      headers: { host: `${host}:${port}` },
      timeout: timeoutMs,
      signal,
    };
    if (proxy.username) {
      const auth = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password || '')}`;
      options.headers['proxy-authorization'] = `Basic ${Buffer.from(auth).toString('base64')}`;
    }
    const request = lib.request(options);
    request.setTimeout(timeoutMs, () => request.destroy(networkError('proxy_timeout', '代理连接超时')));
    request.once('connect', (response, socket) => {
      if (response.statusCode !== 200) {
        socket.destroy();
        reject(networkError('proxy_refused', `代理拒绝了 CONNECT（HTTP ${response.statusCode}）`));
        return;
      }
      socket.setNoDelay?.(true);
      resolve(socket);
    });
    request.once('error', (error) => {
      if (signal?.aborted) return reject(abortError());
      reject(networkError('proxy_failed', `无法连接代理 ${proxy.hostname}:${proxyPort}：${error.message}`, error));
    });
    request.end();
  });
}

function socketReader(socket) {
  let buffered = Buffer.alloc(0);
  let waiter = null;
  let failure = null;
  const onData = (chunk) => {
    buffered = Buffer.concat([buffered, chunk]);
    pump();
  };
  const onError = (error) => {
    failure = error;
    if (waiter) {
      const current = waiter;
      waiter = null;
      current.reject(error);
    }
  };
  function pump() {
    if (!waiter || buffered.length < waiter.bytes) return;
    const out = buffered.subarray(0, waiter.bytes);
    buffered = buffered.subarray(waiter.bytes);
    const current = waiter;
    waiter = null;
    current.resolve(Buffer.from(out));
  }
  socket.on('data', onData);
  socket.on('error', onError);
  return {
    read(bytes) {
      if (failure) return Promise.reject(failure);
      return new Promise((resolve, reject) => {
        waiter = { bytes, resolve, reject };
        pump();
      });
    },
    release() {
      socket.removeListener('data', onData);
      socket.removeListener('error', onError);
      socket.pause();
    },
  };
}

async function socks5Tunnel(proxyUrl, host, port, timeoutMs, signal) {
  const proxy = new URL(proxyUrl);
  const proxyPort = Number(proxy.port) || 1080;
  const socket = await new Promise((resolve, reject) => {
    const connection = net.connect({ host: proxy.hostname, port: proxyPort, signal });
    const timer = setTimeout(() => {
      connection.destroy();
      reject(networkError('proxy_timeout', 'SOCKS5 代理连接超时'));
    }, timeoutMs);
    connection.once('connect', () => {
      clearTimeout(timer);
      connection.setNoDelay?.(true);
      resolve(connection);
    });
    connection.once('error', (error) => {
      clearTimeout(timer);
      if (signal?.aborted) return reject(abortError());
      reject(networkError('proxy_failed', `无法连接 SOCKS5 代理：${error.message}`, error));
    });
  });

  const reader = socketReader(socket);
  const username = proxy.username ? decodeURIComponent(proxy.username) : '';
  const password = proxy.password ? decodeURIComponent(proxy.password) : '';
  const methods = username ? [0x00, 0x02] : [0x00];
  socket.write(Buffer.from([0x05, methods.length, ...methods]));

  let reply;
  try {
    reply = await reader.read(2);
    if (reply[0] !== 0x05) throw networkError('proxy_failed', 'SOCKS5 代理版本不匹配');
    if (reply[1] === 0x02) {
      const user = Buffer.from(username.slice(0, 255));
      const pass = Buffer.from(password.slice(0, 255));
      socket.write(Buffer.concat([
        Buffer.from([0x01, user.length]), user, Buffer.from([pass.length]), pass,
      ]));
      const authReply = await reader.read(2);
      if (authReply[1] !== 0x00) throw networkError('proxy_refused', 'SOCKS5 认证失败');
    } else if (reply[1] !== 0x00) {
      throw networkError('proxy_refused', 'SOCKS5 代理不接受当前认证方式');
    }

    const hostBytes = Buffer.from(host);
    if (hostBytes.length > 255) throw networkError('proxy_failed', 'SOCKS5 目标主机名过长');
    const portBytes = Buffer.alloc(2);
    portBytes.writeUInt16BE(port);
    socket.write(Buffer.concat([
      Buffer.from([0x05, 0x01, 0x00, 0x03, hostBytes.length]), hostBytes, portBytes,
    ]));

    const head = await reader.read(4);
    if (head[1] !== 0x00) throw networkError('proxy_refused', `SOCKS5 连接被拒绝（${head[1]}）`);
    const atyp = head[3];
    if (atyp === 0x01) await reader.read(4);
    else if (atyp === 0x03) {
      const length = await reader.read(1);
      await reader.read(length[0]);
    } else if (atyp === 0x04) await reader.read(16);
    else throw networkError('proxy_failed', 'SOCKS5 返回了未知地址类型');
    await reader.read(2);
  } catch (error) {
    reader.release();
    socket.destroy();
    throw error;
  }
  reader.release();
  return socket;
}

async function openTunnel(proxyUrl, host, port, timeoutMs, signal) {
  if (!proxyUrl) return null;
  const proxy = new URL(proxyUrl);
  if (proxy.protocol === 'socks5:' || proxy.protocol === 'socks5h:' || proxy.protocol === 'socks:') {
    return socks5Tunnel(proxyUrl, host, port, timeoutMs, signal);
  }
  if (proxy.protocol === 'http:' || proxy.protocol === 'https:') {
    return tunnelSocket(proxyUrl, host, port, timeoutMs, signal);
  }
  throw networkError('proxy_failed', `不支持的代理协议：${proxy.protocol}`);
}

function requestOnce(url, {
  method = 'GET', headers = {}, body, timeoutMs = 20_000, proxyUrl = '', signal, maxResponseBytes,
} = {}) {
  if (signal?.aborted) return Promise.reject(abortError());
  return openTunnel(proxyUrl, url.hostname, targetPort(url), timeoutMs, signal ?? undefined).then((tunnel) => new Promise((resolve, reject) => {
    if (signal?.aborted) {
      tunnel?.destroy();
      reject(abortError());
      return;
    }
    const isHttps = url.protocol === 'https:';
    const lib = isHttps ? https : http;
    const options = {
      host: url.hostname,
      port: targetPort(url),
      path: `${url.pathname}${url.search}`,
      method,
      headers,
      timeout: timeoutMs,
    };
    // The tunnel socket has to be handed over through a custom Agent:
    // `options.createConnection` is ignored by Node when `agent: false`, which
    // silently dials the target directly and bypasses the proxy.
    if (tunnel) {
      if (isHttps) {
        const agent = new https.Agent({ keepAlive: false });
        agent.createConnection = () => tls.connect({
          socket: tunnel,
          servername: url.hostname,
          ALPNProtocols: ['http/1.1'],
        });
        options.agent = agent;
      } else {
        const agent = new http.Agent({ keepAlive: false });
        agent.createConnection = () => tunnel;
        options.agent = agent;
      }
    }
    if (body !== undefined && body !== null && !headers['content-length'] && !headers['Content-Length']) {
      options.headers = { ...headers, 'content-length': Buffer.byteLength(String(body)) };
    }

    const request = lib.request(options, (response) => {
      const chunks = [];
      let size = 0;
      response.on('data', (chunk) => {
        size += chunk.length;
        if (maxResponseBytes !== undefined && size > maxResponseBytes) {
          request.destroy(networkError('response_too_large', '响应超过大小上限'));
          return;
        }
        chunks.push(chunk);
      });
      response.once('error', error => {
        cleanup();
        reject(signal?.aborted ? abortError() : error);
      });
      response.on('end', () => {
        cleanup();
        const raw = Buffer.concat(chunks);
        const finalHeaders = normalizeHeaders(response.headers);
        let body;
        try { body = decompress(raw, finalHeaders['content-encoding'], maxResponseBytes); }
        catch (error) { return reject(error); }
        resolve({
          ok: response.statusCode >= 200 && response.statusCode < 300,
          status: response.statusCode,
          headers: finalHeaders,
          body,
          url: url.toString(),
        });
      });
    });
    const onAbort = () => request.destroy(abortError());
    const cleanup = () => signal?.removeEventListener('abort', onAbort);
    signal?.addEventListener('abort', onAbort, { once: true });
    request.setTimeout(timeoutMs, () => {
      request.destroy(networkError('request_timeout', `请求超时（${timeoutMs}ms）`));
    });
    request.once('error', (error) => {
      cleanup();
      if (error?.name === 'AbortError' || error instanceof XError) {
        reject(error);
        return;
      }
      if (error?.code === 'ETIMEDOUT' || error?.code === 'ECONNREFUSED' || error?.code === 'ENOTFOUND'
        || error?.code === 'ECONNRESET' || error?.code === 'EAI_AGAIN') {
        reject(networkError('network', `网络错误：${error.code}`, error));
        return;
      }
      reject(networkError('network', error?.message || '网络请求失败', error));
    });
    request.end(body === undefined || body === null ? undefined : String(body));
  }));
}

export function createTransport({ proxyUrl = '', timeoutMs = 20_000, logger = null } = {}) {
  return {
    proxyUrl,
    timeoutMs,
    async request(url, options = {}) {
      const started = Date.now();
      try {
        return await requestOnce(url instanceof URL ? url : new URL(url), {
          timeoutMs,
          proxyUrl,
          ...options,
        });
      } catch (error) {
        logger?.debug('http request failed', {
          host: (url instanceof URL ? url : new URL(url)).host,
          path: (url instanceof URL ? url : new URL(url)).pathname,
          ms: Date.now() - started,
          message: error?.message,
        });
        throw error;
      }
    },
    close() {
      // No persistent agents are kept.
    },
  };
}
