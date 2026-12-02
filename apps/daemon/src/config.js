// Configuration for the daemon. One JSON file in the data directory, with a
// few environment overrides so Docker/systemd deployments need no file edit.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SITE_NAMES } from '@wt/shared';

export const DEFAULT_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
  + '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export const SITE_PROXY_MODES = Object.freeze(['inherit', 'proxy', 'direct']);
const SITE_KEYS = Object.freeze(Object.keys(SITE_NAMES));
const DEFAULT_SITE_PROXIES = Object.freeze(Object.fromEntries(SITE_KEYS.map((site) => [site, 'inherit'])));

export const DEFAULT_CONFIG = Object.freeze({
  serverUrl: '',
  account: Object.freeze({ username: '', password: '' }),
  computerToken: '',
  proxy: Object.freeze({ url: '', scope: 'x-only', sites: DEFAULT_SITE_PROXIES }),
  // How the daemon talks to the WatchTogether server itself (not to X).
  computer: Object.freeze({ pollMs: 4_000, retryMs: 10_000, apiTimeoutMs: 10_000 }),
  x: Object.freeze({
    mode: 'auto',
    browserPath: '',
    xapiPath: '',
    browserIdleMs: 10 * 60 * 1000,
    probeIntervalMs: 6 * 60 * 60 * 1000,
    maxConcurrent: 2,
    minIntervalMs: 250,
    requestTimeoutMs: 20_000,
    rateLimitCooldownMs: 3 * 60 * 1000,
    shellTtlMs: 6 * 60 * 60 * 1000,
    userAgent: DEFAULT_USER_AGENT,
  }),
  adminHttp: Object.freeze({ enabled: true, host: '127.0.0.1', port: 4319 }),
  log: Object.freeze({ level: 'info', keepDays: 7 }),
});

// Bounds for every numeric setting. The console renders the same ranges and
// normalizeConfig clamps to them, so a hand-edited config.json cannot push the
// daemon outside values that were actually tested.
export const CONFIG_LIMITS = Object.freeze({
  'computer.pollMs': Object.freeze([2_000, 15_000]),
  'computer.retryMs': Object.freeze([5_000, 60_000]),
  'computer.apiTimeoutMs': Object.freeze([5_000, 30_000]),
  'x.maxConcurrent': Object.freeze([1, 4]),
  'x.minIntervalMs': Object.freeze([0, 5_000]),
  'x.requestTimeoutMs': Object.freeze([5_000, 60_000]),
  'x.rateLimitCooldownMs': Object.freeze([30_000, 30 * 60_000]),
  'x.shellTtlMs': Object.freeze([30 * 60_000, 24 * 60 * 60_000]),
  'x.browserIdleMs': Object.freeze([60_000, 6 * 60 * 60_000]),
  'x.probeIntervalMs': Object.freeze([5 * 60_000, 24 * 60 * 60_000]),
  'adminHttp.port': Object.freeze([1024, 65535]),
  'log.keepDays': Object.freeze([1, 90]),
});

// Something editable only because `wt-daemon start` already bound the console
// on the old value. Everything else applies while the process keeps running.
export const RESTART_CONFIG_PATHS = Object.freeze([
  'adminHttp.enabled',
  'adminHttp.host',
  'adminHttp.port',
]);

// Fields the loopback console may edit. The server URL, the computer account
// and the issued token are deliberately absent: changing them means re-running
// `wt-daemon init`, which also re-registers the computer key.
export const EDITABLE_CONFIG_PATHS = Object.freeze({
  'proxy.url': 'string',
  'proxy.scope': Object.freeze(['x-only', 'all']),
  ...Object.fromEntries(SITE_KEYS.map((site) => [`proxy.sites.${site}`, SITE_PROXY_MODES])),
  'x.mode': Object.freeze(['auto', 'direct', 'browser']),
  'x.browserPath': 'string',
  'x.userAgent': 'string',
  'computer.pollMs': 'number',
  'computer.retryMs': 'number',
  'computer.apiTimeoutMs': 'number',
  'x.maxConcurrent': 'number',
  'x.minIntervalMs': 'number',
  'x.requestTimeoutMs': 'number',
  'x.rateLimitCooldownMs': 'number',
  'x.shellTtlMs': 'number',
  'x.browserIdleMs': 'number',
  'x.probeIntervalMs': 'number',
  'adminHttp.port': 'number',
  'log.level': Object.freeze(['debug', 'info', 'warn', 'error']),
  'log.keepDays': 'number',
});

export function getConfigPath(value, dotted) {
  let current = value;
  for (const key of String(dotted).split('.')) {
    if (current === null || current === undefined || typeof current !== 'object') return undefined;
    current = current[key];
  }
  return current;
}

function setConfigPath(target, dotted, value) {
  const parts = String(dotted).split('.');
  let node = target;
  for (let i = 0; i < parts.length - 1; i += 1) {
    if (!node[parts[i]] || typeof node[parts[i]] !== 'object') node[parts[i]] = {};
    node = node[parts[i]];
  }
  node[parts[parts.length - 1]] = value;
}

export function platformDataDir({
  platform = process.platform,
  env = process.env,
  home = os.homedir(),
} = {}) {
  if (platform === 'win32') {
    return path.join(env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'WatchTogether', 'daemon');
  }
  if (platform === 'darwin') {
    return path.join(home, 'Library', 'Application Support', 'WatchTogether', 'daemon');
  }
  return path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), 'watchtogether-daemon');
}

export function resolveDataDir({ argv = [], env = process.env } = {}) {
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--data-dir' && argv[i + 1]) return path.resolve(argv[i + 1]);
    if (argv[i].startsWith('--data-dir=')) return path.resolve(argv[i].slice('--data-dir='.length));
  }
  if (env.WT_DATA_DIR) return path.resolve(env.WT_DATA_DIR);
  return platformDataDir({ env });
}

function merge(base, value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return base;
  const out = { ...base };
  for (const [key, item] of Object.entries(value)) {
    const current = base?.[key];
    out[key] = current && typeof current === 'object' && !Array.isArray(current)
      ? merge(current, item)
      : item;
  }
  return out;
}

function clamp(value, min, max, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, number));
}

function bounded(value, dotted, fallback) {
  const [min, max] = CONFIG_LIMITS[dotted];
  return clamp(value, min, max, fallback);
}

export function normalizeConfig(value) {
  const merged = merge(DEFAULT_CONFIG, value);
  return {
    serverUrl: String(merged.serverUrl || '').replace(/\/+$/, ''),
    account: {
      username: String(merged.account?.username || '').trim().slice(0, 80),
      password: String(merged.account?.password || '').slice(0, 200),
    },
    computerToken: String(merged.computerToken || '').trim(),
    proxy: {
      url: String(merged.proxy?.url || '').trim(),
      scope: merged.proxy?.scope === 'all' ? 'all' : 'x-only',
      sites: Object.fromEntries(SITE_KEYS.map((site) => {
        const mode = merged.proxy?.sites?.[site];
        return [site, SITE_PROXY_MODES.includes(mode) ? mode : 'inherit'];
      })),
    },
    computer: {
      pollMs: bounded(merged.computer?.pollMs, 'computer.pollMs', DEFAULT_CONFIG.computer.pollMs),
      retryMs: bounded(merged.computer?.retryMs, 'computer.retryMs', DEFAULT_CONFIG.computer.retryMs),
      apiTimeoutMs: bounded(merged.computer?.apiTimeoutMs, 'computer.apiTimeoutMs', DEFAULT_CONFIG.computer.apiTimeoutMs),
    },
    x: {
      mode: ['auto', 'direct', 'browser'].includes(merged.x?.mode) ? merged.x.mode : 'auto',
      browserPath: String(merged.x?.browserPath || '').trim(),
      xapiPath: String(merged.x?.xapiPath || '').trim(),
      browserIdleMs: bounded(merged.x?.browserIdleMs, 'x.browserIdleMs', DEFAULT_CONFIG.x.browserIdleMs),
      probeIntervalMs: bounded(merged.x?.probeIntervalMs, 'x.probeIntervalMs', DEFAULT_CONFIG.x.probeIntervalMs),
      maxConcurrent: bounded(merged.x?.maxConcurrent, 'x.maxConcurrent', DEFAULT_CONFIG.x.maxConcurrent),
      minIntervalMs: bounded(merged.x?.minIntervalMs, 'x.minIntervalMs', DEFAULT_CONFIG.x.minIntervalMs),
      requestTimeoutMs: bounded(merged.x?.requestTimeoutMs, 'x.requestTimeoutMs', DEFAULT_CONFIG.x.requestTimeoutMs),
      rateLimitCooldownMs: bounded(merged.x?.rateLimitCooldownMs, 'x.rateLimitCooldownMs', DEFAULT_CONFIG.x.rateLimitCooldownMs),
      shellTtlMs: bounded(merged.x?.shellTtlMs, 'x.shellTtlMs', DEFAULT_CONFIG.x.shellTtlMs),
      userAgent: String(merged.x?.userAgent || DEFAULT_USER_AGENT).slice(0, 300),
    },
    adminHttp: {
      enabled: merged.adminHttp?.enabled !== false,
      host: String(merged.adminHttp?.host || '127.0.0.1'),
      port: bounded(merged.adminHttp?.port, 'adminHttp.port', DEFAULT_CONFIG.adminHttp.port),
    },
    log: {
      level: ['debug', 'info', 'warn', 'error'].includes(merged.log?.level) ? merged.log.level : 'info',
      keepDays: bounded(merged.log?.keepDays, 'log.keepDays', DEFAULT_CONFIG.log.keepDays),
    },
  };
}

/**
 * Merge an edit from the local console into the running config.
 *
 * Only EDITABLE_CONFIG_PATHS are read from `patch`; anything else (the account,
 * the computer token, the server URL) survives untouched. Values are clamped by
 * normalizeConfig, so an out-of-range number becomes the nearest valid one
 * rather than an error the page would have to explain.
 */
export function applyConfigPatch(current, patch) {
  const next = JSON.parse(JSON.stringify(normalizeConfig(current)));
  for (const [dotted, spec] of Object.entries(EDITABLE_CONFIG_PATHS)) {
    const raw = getConfigPath(patch, dotted);
    if (raw === undefined || raw === null) continue;
    if (Array.isArray(spec)) {
      const value = String(raw);
      if (!spec.includes(value)) continue;
      setConfigPath(next, dotted, value);
    } else if (spec === 'number') {
      const value = Number(raw);
      if (!Number.isFinite(value)) continue;
      setConfigPath(next, dotted, value);
    } else {
      setConfigPath(next, dotted, String(raw).trim());
    }
  }
  if (next.proxy.url) {
    let parsed = null;
    try {
      parsed = new URL(next.proxy.url);
    } catch {
      parsed = null;
    }
    if (!parsed || !['http:', 'https:', 'socks5:', 'socks5h:', 'socks:'].includes(parsed.protocol)) {
      throw Object.assign(
        new Error('代理地址无效：请填写 http://、https:// 或 socks5:// 开头的地址'),
        { status: 400 },
      );
    }
  }
  return normalizeConfig(next);
}

/** Field paths whose saved value only takes effect after a restart. */
export function restartRequiredFields(next, running) {
  return RESTART_CONFIG_PATHS.filter(
    (dotted) => getConfigPath(next, dotted) !== getConfigPath(running, dotted),
  );
}

/** The config.json shape the console reads: credentials never leave the disk. */
export function redactConfigForAdmin(config) {
  const value = normalizeConfig(config);
  return {
    serverUrl: value.serverUrl,
    account: { username: value.account.username, hasPassword: Boolean(value.account.password) },
    hasComputerToken: Boolean(value.computerToken),
    proxy: { ...value.proxy, sites: { ...value.proxy.sites } },
    computer: { ...value.computer },
    x: { ...value.x },
    adminHttp: { ...value.adminHttp },
    log: { ...value.log },
  };
}

/**
 * Reset every tunable back to its default while keeping the things that make
 * this machine "this machine": the site, the computer account, the token and
 * the local proxy address.
 */
export function resetConfigToDefaults(current) {
  const value = normalizeConfig(current);
  return normalizeConfig({
    ...normalizeConfig({}),
    serverUrl: value.serverUrl,
    account: value.account,
    computerToken: value.computerToken,
    proxy: { url: value.proxy.url, scope: DEFAULT_CONFIG.proxy.scope, sites: { ...DEFAULT_SITE_PROXIES } },
  });
}

/**
 * Effective proxy URL for a given media site ('x', 'youtube', 'bilibili', ...).
 * Returns '' when the site should connect directly.
 */
export function effectiveSiteProxy(config, site) {
  const url = String(config?.proxy?.url || '').trim();
  if (!url) return '';
  const mode = config?.proxy?.sites?.[site] || 'inherit';
  if (mode === 'direct') return '';
  if (mode === 'proxy') return url;
  if (config?.proxy?.scope === 'all') return url;
  return ['x', 'youtube'].includes(site) ? url : '';
}

export function loadConfig(dataDir, env = process.env) {
  let stored = {};
  try {
    stored = JSON.parse(fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8'));
  } catch {
    stored = {};
  }
  const merged = normalizeConfig(stored);
  // Environment overrides win over the file, but not over an explicit CLI flag.
  if (env.WT_SERVER_URL) merged.serverUrl = String(env.WT_SERVER_URL).replace(/\/+$/, '');
  if (env.WT_ACCOUNT_USERNAME) merged.account.username = String(env.WT_ACCOUNT_USERNAME).trim();
  if (env.WT_ACCOUNT_PASSWORD) merged.account.password = String(env.WT_ACCOUNT_PASSWORD);
  if (env.WT_COMPUTER_TOKEN) merged.computerToken = String(env.WT_COMPUTER_TOKEN).trim();
  if (env.WT_PROXY) merged.proxy.url = String(env.WT_PROXY).trim();
  if (env.WT_PROXY_SCOPE) merged.proxy.scope = env.WT_PROXY_SCOPE === 'all' ? 'all' : 'x-only';
  if (env.WT_X_MODE) {
    merged.x.mode = ['auto', 'direct', 'browser'].includes(env.WT_X_MODE) ? env.WT_X_MODE : merged.x.mode;
  }
  if (env.WT_BROWSER_PATH) merged.x.browserPath = String(env.WT_BROWSER_PATH).trim();
  if (env.WT_ADMIN_PORT) merged.adminHttp.port = clamp(env.WT_ADMIN_PORT, 1024, 65535, merged.adminHttp.port);
  if (env.WT_LOG_LEVEL) {
    merged.log.level = ['debug', 'info', 'warn', 'error'].includes(env.WT_LOG_LEVEL)
      ? env.WT_LOG_LEVEL
      : merged.log.level;
  }
  return merged;
}

export function writeFileAtomic(filePath, text, { mode = 0o600 } = {}) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, text, { mode });
  try {
    fs.renameSync(tmp, filePath);
  } catch (error) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // Ignore.
    }
    throw error;
  }
}

export function saveConfig(dataDir, config) {
  const normalized = normalizeConfig(config);
  writeFileAtomic(path.join(dataDir, 'config.json'), `${JSON.stringify(normalized, null, 2)}\n`, { mode: 0o600 });
  return normalized;
}
