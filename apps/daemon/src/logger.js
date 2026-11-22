// Structured, redacting logger for the daemon.
//
// Credentials must never reach a log file: X cookies, bearer headers, the
// computer account token and room keys are masked both by key name and by a
// text scrub that catches them inside formatted messages.

import fs from 'node:fs';
import path from 'node:path';

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };

const SECRET_KEY = /^(auth_token|ct0|authorization|cookie|set-cookie|computertoken|computer_token|roomkey|room_key|privatekey|private_key|password|token|replykey|publickey)$/i;

const TEXT_SCRUBBERS = [
  [/(auth_token=)[^;\s"']+/gi, '$1***'],
  [/(ct0=)[^;\s"']+/gi, '$1***'],
  [/((?:authorization|cookie|x-csrf-token)\s*:\s*)(?!Bearer\s)[^\r\n"']+/gi, '$1***'],
  [/((?:authorization)\s*:\s*Bearer\s+)\S+/gi, '$1***'],
  [/(Bearer\s+)[A-Za-z0-9%._-]{16,}/g, '$1***'],
];

function scrubText(value) {
  let text = String(value);
  for (const [pattern, replacement] of TEXT_SCRUBBERS) text = text.replace(pattern, replacement);
  return text;
}

function redact(value, depth = 0) {
  if (depth > 6) return '[deep]';
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return scrubText(value);
  if (typeof value !== 'object') return value;
  if (value instanceof Error) {
    return { name: value.name, code: value.code || '', message: scrubText(value.message) };
  }
  if (Array.isArray(value)) return value.slice(0, 50).map(item => redact(item, depth + 1));
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    out[key] = SECRET_KEY.test(key) ? '***' : redact(item, depth + 1);
  }
  return out;
}

function dayStamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function line(level, message, meta) {
  const parts = [new Date().toISOString(), level.toUpperCase().padEnd(5), scrubText(message)];
  if (meta !== undefined) parts.push(JSON.stringify(redact(meta)));
  return `${parts.join(' ')}\n`;
}

export function createLogger({
  dataDir = '',
  level = 'info',
  keepDays = 7,
  stdout = true,
} = {}) {
  let threshold = LEVELS[level] ?? LEVELS.info;
  let keep = Math.max(1, Number(keepDays) || 7);
  let stream = null;
  let streamDate = '';
  let dirChecked = false;

  function logDir() {
    return dataDir ? path.join(dataDir, 'logs') : '';
  }

  function cleanupOldLogs(dir) {
    let names = [];
    try {
      names = fs.readdirSync(dir);
    } catch {
      return;
    }
    const cutoff = Date.now() - Math.max(1, keep) * 24 * 60 * 60 * 1000;
    for (const name of names) {
      if (!/^daemon-\d{4}-\d{2}-\d{2}\.log$/.test(name)) continue;
      const file = path.join(dir, name);
      try {
        if (fs.statSync(file).mtimeMs < cutoff) fs.unlinkSync(file);
      } catch {
        // Retention is best effort.
      }
    }
  }

  function ensureStream() {
    if (!dataDir) return null;
    const today = dayStamp();
    if (stream && streamDate === today) return stream;
    try {
      stream?.end();
    } catch {
      // Ignore.
    }
    stream = null;
    try {
      const dir = logDir();
      fs.mkdirSync(dir, { recursive: true });
      if (!dirChecked) {
        dirChecked = true;
        cleanupOldLogs(dir);
      }
      stream = fs.createWriteStream(path.join(dir, `daemon-${today}.log`), { flags: 'a' });
      stream.on('error', () => { stream = null; });
      streamDate = today;
    } catch {
      stream = null;
    }
    return stream;
  }

  function write(levelName, message, meta) {
    if ((LEVELS[levelName] ?? 0) < threshold) return;
    const text = line(levelName, message, meta);
    if (stdout) {
      const target = levelName === 'error' ? process.stderr : process.stdout;
      target.write(text);
    }
    const out = ensureStream();
    try {
      out?.write(text);
    } catch {
      // Logging must never break the service.
    }
  }

  return {
    level,
    debug: (message, meta) => write('debug', message, meta),
    info: (message, meta) => write('info', message, meta),
    warn: (message, meta) => write('warn', message, meta),
    error: (message, meta) => write('error', message, meta),
    // The console edits these while the daemon runs; the next log line uses
    // the new threshold.
    setLevel(nextLevel) {
      if (!(nextLevel in LEVELS)) return;
      threshold = LEVELS[nextLevel];
    },
    setKeepDays(nextKeepDays) {
      const value = Number(nextKeepDays);
      if (!Number.isFinite(value)) return;
      keep = Math.min(90, Math.max(1, value));
      if (dataDir) cleanupOldLogs(logDir());
    },
    close: () => {
      try {
        stream?.end();
      } catch {
        // Ignore.
      }
      stream = null;
    },
  };
}
