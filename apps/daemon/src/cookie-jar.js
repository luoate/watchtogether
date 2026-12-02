// X login cookies for the daemon.
//
// The jar accepts the four formats users actually have at hand (a key/value
// object, a copied `Cookie:` header, a JSON export, a Netscape cookies.txt),
// replays matching cookies on every request, and writes rotated `ct0` values
// back to disk. Cookie values are never logged.

import fs from 'node:fs';
import path from 'node:path';

import { writeFileAtomic } from './config.js';

const NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const RELEVANT_DOMAIN = /(^|\.)(x\.com|twitter\.com|twimg\.com)$/i;
const MAX_COOKIES = 160;

export const COOKIE_FILE_VERSION = 1;

function cleanName(value) {
  const name = String(value ?? '').trim();
  return NAME_RE.test(name) ? name : '';
}

function cleanValue(value) {
  return String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/^"(.*)"$/, '$1')
    .slice(0, 8192);
}

function cleanDomain(value, fallbackHost = 'x.com') {
  let domain = String(value || fallbackHost).trim().toLowerCase();
  domain = domain.replace(/^\./, '').replace(/:\d+$/, '');
  return domain || fallbackHost;
}

function cleanPath(value) {
  const pathValue = String(value || '/').trim();
  if (!pathValue.startsWith('/')) return '/';
  return pathValue.slice(0, 512);
}

function expiresToMs(value) {
  if (value === undefined || value === null || value === '') return 0;
  if (typeof value === 'number') {
    // JSON exports use seconds; tolerate millisecond values too.
    return value > 1e12 ? Math.round(value) : Math.round(value * 1000);
  }
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? parsed : 0;
}

function normalizeEntry(input, fallbackHost = 'x.com') {
  const name = cleanName(input?.name);
  if (!name) return null;
  const domain = cleanDomain(input?.domain, fallbackHost);
  if (!RELEVANT_DOMAIN.test(domain)) return null;
  const hostOnly = input?.hostOnly === true;
  const entry = {
    name,
    value: cleanValue(input?.value),
    domain,
    path: cleanPath(input?.path),
    hostOnly,
    secure: input?.secure !== false,
    httpOnly: input?.httpOnly === true,
    expires: expiresToMs(input?.expires ?? input?.expirationDate),
    sameSite: ['Strict', 'Lax', 'None'].includes(input?.sameSite) ? input.sameSite : '',
  };
  if (entry.expires && entry.expires <= Date.now()) return null;
  return entry;
}

function hostMatches(host, entry) {
  const target = String(host || '').toLowerCase();
  if (entry.hostOnly) return target === entry.domain;
  return target === entry.domain || target.endsWith(`.${entry.domain}`);
}

function pathMatches(requestPath, cookiePath) {
  if (cookiePath === '/') return true;
  if (!requestPath.startsWith(cookiePath)) return false;
  return requestPath.length === cookiePath.length
    || requestPath[cookiePath.length] === '/'
    || cookiePath.endsWith('/');
}

function parseHeader(value, fallbackHost) {
  const text = String(value || '').replace(/^\s*cookie\s*:\s*/i, '').trim();
  const entries = [];
  for (const part of text.split(';')) {
    const index = part.indexOf('=');
    if (index <= 0) continue;
    const name = cleanName(part.slice(0, index));
    if (!name) continue;
    entries.push(normalizeEntry({
      name,
      value: part.slice(index + 1),
      domain: fallbackHost,
      hostOnly: false,
      secure: true,
    }, fallbackHost));
  }
  return entries.filter(Boolean);
}

function parseNetscape(text) {
  const entries = [];
  for (const rawLine of text.split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line) continue;
    let httpOnly = false;
    if (line.startsWith('#HttpOnly_')) {
      httpOnly = true;
      line = line.slice('#HttpOnly_'.length);
    } else if (line.startsWith('#')) {
      continue;
    }
    const fields = line.split('\t');
    if (fields.length < 7) continue;
    const [domain, , cookiePath, secure, expires, name, ...rest] = fields;
    entries.push(normalizeEntry({
      name,
      value: rest.join('\t'),
      domain,
      path: cookiePath,
      secure: String(secure).toUpperCase() === 'TRUE',
      httpOnly,
      expires: Number(expires) || 0,
    }));
  }
  return entries.filter(Boolean);
}

function parseJsonArray(list, fallbackHost) {
  const entries = [];
  for (const item of Array.isArray(list) ? list : []) {
    if (!item || typeof item !== 'object') continue;
    entries.push(normalizeEntry({
      name: item.name,
      value: item.value,
      domain: item.domain,
      path: item.path,
      secure: item.secure,
      httpOnly: item.httpOnly,
      expires: item.expirationDate ?? item.expires ?? item.expiration,
      sameSite: item.sameSite,
    }, fallbackHost));
  }
  return entries.filter(Boolean);
}

export function parseCookieInput(input, { fallbackHost = 'x.com' } = {}) {
  const text = typeof input === 'string' ? input.trim() : input;
  if (text === undefined || text === null || text === '') {
    throw new Error('Cookie 内容为空');
  }

  if (typeof text === 'object' && !Array.isArray(text)) {
    if (Array.isArray(text.cookies)) {
      const entries = parseJsonArray(text.cookies, fallbackHost);
      return { format: 'json', entries };
    }
    const looksLikeEntries = ['name', 'value'].every(key => key in text);
    if (looksLikeEntries) {
      const entries = [normalizeEntry(text, fallbackHost)].filter(Boolean);
      return { format: 'json', entries };
    }
    const entries = [];
    for (const [name, value] of Object.entries(text)) {
      if (typeof value !== 'string') continue;
      entries.push(normalizeEntry({ name, value, domain: fallbackHost, secure: true }, fallbackHost));
    }
    return { format: 'object', entries: entries.filter(Boolean) };
  }

  const string = String(text);
  if (/^\s*[\[{]/.test(string)) {
    let parsed;
    try {
      parsed = JSON.parse(string);
    } catch {
      throw new Error('Cookie JSON 无法解析');
    }
    return parseCookieInput(parsed, { fallbackHost });
  }

  if (/Netscape HTTP Cookie File/i.test(string) || /\tTRUE\t|\tFALSE\t/.test(string)) {
    const entries = parseNetscape(string);
    return { format: 'netscape', entries };
  }

  if (string.includes('=')) {
    const entries = parseHeader(string, fallbackHost);
    return { format: 'header', entries };
  }

  throw new Error('无法识别 Cookie 格式：支持键值对、Cookie 请求头、JSON 导出、Netscape cookies.txt');
}

export class CookieJar {
  constructor({
    filePath = '',
    logger = null,
    now = Date.now,
    autoSave = true,
    saveDebounceMs = 300,
  } = {}) {
    this.filePath = filePath;
    this.logger = logger;
    this.now = now;
    this.autoSave = autoSave;
    this.saveDebounceMs = saveDebounceMs;
    this.cookies = new Map();
    this.updatedAt = 0;
    this.timer = null;
  }

  key(entry) {
    return `${entry.domain}|${entry.path}|${entry.name}`;
  }

  load() {
    if (!this.filePath) return this;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
      const list = Array.isArray(parsed) ? parsed : parsed?.cookies;
      for (const entry of parseJsonArray(list, 'x.com')) this.setEntry(entry);
      this.updatedAt = Number(parsed?.updatedAt || 0) || this.updatedAt;
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        this.logger?.warn('x cookie file unreadable', { file: this.filePath, message: error?.message });
      }
    }
    return this;
  }

  setEntry(entry) {
    if (!entry) return false;
    if (entry.expires && entry.expires <= this.now()) {
      this.cookies.delete(this.key(entry));
      return false;
    }
    if (this.cookies.size >= MAX_COOKIES && !this.cookies.has(this.key(entry))) {
      // Drop the oldest session cookie rather than refuse a rotated ct0.
      const first = this.cookies.keys().next().value;
      if (first) this.cookies.delete(first);
    }
    this.cookies.set(this.key(entry), entry);
    this.updatedAt = this.now();
    if (this.autoSave) this.scheduleSave();
    return true;
  }

  setAll(entries) {
    let count = 0;
    for (const entry of entries) if (this.setEntry(entry)) count += 1;
    return count;
  }

  import(input) {
    const { format, entries } = parseCookieInput(input);
    const accepted = this.setAll(entries);
    return { format, accepted, total: entries.length, login: this.hasLogin() };
  }

  entries() {
    return [...this.cookies.values()];
  }

  headerFor(urlString) {
    const url = urlString instanceof URL ? urlString : new URL(urlString);
    const host = url.hostname.toLowerCase();
    const pathname = url.pathname || '/';
    const now = this.now();
    const matching = [];
    for (const entry of this.cookies.values()) {
      if (entry.expires && entry.expires <= now) continue;
      if (!hostMatches(host, entry)) continue;
      if (!pathMatches(pathname, entry.path)) continue;
      if (entry.secure && url.protocol !== 'https:') continue;
      matching.push(entry);
    }
    matching.sort((a, b) => b.path.length - a.path.length || a.name.localeCompare(b.name));
    return matching.map(entry => `${entry.name}=${entry.value}`).join('; ');
  }

  applySetCookie(setCookie, requestUrl) {
    const list = Array.isArray(setCookie) ? setCookie : (setCookie ? [setCookie] : []);
    if (!list.length) return 0;
    const request = requestUrl instanceof URL ? requestUrl : new URL(requestUrl);
    const defaultHost = request.hostname.toLowerCase();
    let applied = 0;
    for (const raw of list) {
      const parts = String(raw || '').split(';');
      const first = parts.shift() || '';
      const index = first.indexOf('=');
      if (index <= 0) continue;
      const name = cleanName(first.slice(0, index));
      if (!name) continue;
      const value = cleanValue(first.slice(index + 1));
      let domain = '';
      let cookiePath = '/';
      let expires = 0;
      let secure = false;
      let httpOnly = false;
      let sameSite = '';
      let maxAge = null;
      for (const attribute of parts) {
        const eq = attribute.indexOf('=');
        const key = (eq < 0 ? attribute : attribute.slice(0, eq)).trim().toLowerCase();
        const attrValue = eq < 0 ? '' : attribute.slice(eq + 1).trim();
        if (key === 'domain') domain = attrValue;
        else if (key === 'path') cookiePath = attrValue;
        else if (key === 'expires') expires = expiresToMs(attrValue);
        else if (key === 'max-age') maxAge = Number(attrValue);
        else if (key === 'secure') secure = true;
        else if (key === 'httponly') httpOnly = true;
        else if (key === 'samesite') sameSite = attrValue;
      }
      if (maxAge !== null && Number.isFinite(maxAge)) expires = this.now() + maxAge * 1000;
      const hostOnly = !domain;
      const finalDomain = cleanDomain(domain || defaultHost, defaultHost);
      if (!RELEVANT_DOMAIN.test(finalDomain)) continue;
      const entry = {
        name,
        value,
        domain: finalDomain,
        path: cleanPath(cookiePath),
        hostOnly,
        secure: secure || request.protocol === 'https:',
        httpOnly,
        expires,
        sameSite: ['Strict', 'Lax', 'None'].includes(sameSite) ? sameSite : '',
      };
      if (expires && expires <= this.now()) {
        this.cookies.delete(this.key(entry));
        this.updatedAt = this.now();
        applied += 1;
        continue;
      }
      this.setEntry(entry);
      applied += 1;
    }
    if (applied && this.autoSave) this.scheduleSave();
    return applied;
  }

  has(name) {
    const entry = [...this.cookies.values()].find(item => item.name === name);
    return Boolean(entry && entry.value);
  }

  get(name) {
    const entry = [...this.cookies.values()].find(item => item.name === name);
    return entry?.value || '';
  }

  hasLogin() {
    return this.has('auth_token') && this.has('ct0');
  }

  count() {
    return this.cookies.size;
  }

  names() {
    return this.entries().map(entry => entry.name).sort();
  }

  clear() {
    this.cookies.clear();
    this.dirty = true;
    this.scheduleFlush();
  }

  // CDP accepts cookies for a browser context, not for a request. Domain
  // cookies are written with a leading dot so x.com and www.x.com share them.
  toCdpCookies() {
    const now = this.now();
    return this.entries()
      .filter(entry => !entry.expires || entry.expires > now)
      .map(entry => {
        const cookie = {
          name: entry.name,
          value: entry.value,
          domain: entry.hostOnly ? entry.domain : `.${entry.domain}`,
          path: entry.path,
          secure: entry.secure,
          httpOnly: entry.httpOnly,
        };
        if (entry.expires) cookie.expires = Math.floor(entry.expires / 1000);
        if (entry.sameSite) cookie.sameSite = entry.sameSite;
        return cookie;
      });
  }

  // The browser may have refreshed ct0 while it was open. Replace every
  // relevant-domain cookie with the browser's copy so the two engines agree.
  mergeCdpCookies(list) {
    const relevant = (Array.isArray(list) ? list : []).filter(cookie => RELEVANT_DOMAIN.test(
      cleanDomain(cookie?.domain, ''),
    ));
    if (!relevant.length) return 0;
    for (const [key, entry] of [...this.cookies.entries()]) {
      if (RELEVANT_DOMAIN.test(entry.domain)) this.cookies.delete(key);
    }
    let count = 0;
    for (const cookie of relevant) {
      const domain = cleanDomain(cookie.domain, 'x.com');
      const hostOnly = !String(cookie.domain || '').startsWith('.');
      const entry = normalizeEntry({
        name: cookie.name,
        value: cookie.value,
        domain,
        path: cookie.path,
        hostOnly,
        secure: cookie.secure,
        httpOnly: cookie.httpOnly,
        expires: cookie.expires ? Math.round(cookie.expires * 1000) : 0,
        sameSite: cookie.sameSite,
      }, domain);
      if (entry) {
        this.cookies.set(this.key(entry), entry);
        count += 1;
      }
    }
    this.updatedAt = this.now();
    if (this.autoSave) this.scheduleSave();
    return count;
  }

  scheduleSave() {
    if (!this.filePath) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      try {
        this.flushSync();
      } catch (error) {
        this.logger?.error('x cookie flush failed', { message: error?.message });
      }
    }, this.saveDebounceMs);
    this.timer.unref?.();
  }

  flushSync() {
    if (!this.filePath) return;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const payload = {
      v: COOKIE_FILE_VERSION,
      updatedAt: this.updatedAt || this.now(),
      cookies: this.entries(),
    };
    writeFileAtomic(this.filePath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
  }

  // Safe for logs and status pages: names and timestamps, never values.
  snapshot() {
    return {
      count: this.cookies.size,
      login: this.hasLogin(),
      names: this.names(),
      updatedAt: this.updatedAt,
      file: this.filePath ? path.basename(this.filePath) : '',
    };
  }
}
