// Configuration for the daemon. One JSON file in the data directory, with a
// few environment overrides so Docker/systemd deployments need no file edit.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
  + '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export const DEFAULT_CONFIG = Object.freeze({
  serverUrl: '',
  account: Object.freeze({ username: '', password: '' }),
  computerToken: '',
  proxy: Object.freeze({ url: '', scope: 'x-only' }),
  x: Object.freeze({
    mode: 'auto',
    browserPath: '',
    xapiPath: '',
    browserIdleMs: 10 * 60 * 1000,
    probeIntervalMs: 6 * 60 * 60 * 1000,
    maxConcurrent: 2,
    minIntervalMs: 250,
    requestTimeoutMs: 20_000,
    userAgent: DEFAULT_USER_AGENT,
  }),
  adminHttp: Object.freeze({ enabled: true, host: '127.0.0.1', port: 4319 }),
  log: Object.freeze({ level: 'info', keepDays: 7 }),
});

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
    },
    x: {
      mode: ['auto', 'direct', 'browser'].includes(merged.x?.mode) ? merged.x.mode : 'auto',
      browserPath: String(merged.x?.browserPath || '').trim(),
      xapiPath: String(merged.x?.xapiPath || '').trim(),
      browserIdleMs: clamp(merged.x?.browserIdleMs, 60_000, 6 * 60 * 60 * 1000, 10 * 60 * 1000),
      probeIntervalMs: clamp(merged.x?.probeIntervalMs, 5 * 60 * 1000, 24 * 60 * 60 * 1000, 6 * 60 * 60 * 1000),
      maxConcurrent: clamp(merged.x?.maxConcurrent, 1, 4, 2),
      minIntervalMs: clamp(merged.x?.minIntervalMs, 0, 5000, 250),
      requestTimeoutMs: clamp(merged.x?.requestTimeoutMs, 5000, 60_000, 20_000),
      userAgent: String(merged.x?.userAgent || DEFAULT_USER_AGENT).slice(0, 300),
    },
    adminHttp: {
      enabled: merged.adminHttp?.enabled !== false,
      host: String(merged.adminHttp?.host || '127.0.0.1'),
      port: clamp(merged.adminHttp?.port, 1024, 65535, 4319),
    },
    log: {
      level: ['debug', 'info', 'warn', 'error'].includes(merged.log?.level) ? merged.log.level : 'info',
      keepDays: clamp(merged.log?.keepDays, 1, 90, 7),
    },
  };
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
