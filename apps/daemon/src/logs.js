// Reads the daemon's own log files for the local console.
//
// Lines are already redacted when written, so tailing them cannot leak
// cookies or tokens. Only the tail of the newest file is read; a long-running
// daemon can have megabytes of history and the console needs 100 lines.

import fs from 'node:fs';
import path from 'node:path';

const TAIL_BYTES = 256 * 1024;

function logFiles(dataDir) {
  const dir = path.join(dataDir, 'logs');
  let names = [];
  try {
    names = fs.readdirSync(dir).filter(name => /^daemon-\d{4}-\d{2}-\d{2}\.log$/.test(name)).sort();
  } catch {
    return [];
  }
  return names.map(name => path.join(dir, name));
}

export function readRecentLogs(dataDir, { lines = 100 } = {}) {
  const limit = Math.max(1, Math.min(1000, Number(lines) || 100));
  const files = logFiles(dataDir);
  if (files.length === 0) return { file: '', lines: [] };
  const file = files[files.length - 1];
  let text = '';
  try {
    const stat = fs.statSync(file);
    const start = Math.max(0, stat.size - TAIL_BYTES);
    const handle = fs.openSync(file, 'r');
    try {
      const buffer = Buffer.alloc(stat.size - start);
      fs.readSync(handle, buffer, 0, buffer.length, start);
      text = buffer.toString('utf8');
    } finally {
      fs.closeSync(handle);
    }
  } catch {
    return { file: path.basename(file), lines: [] };
  }
  const all = text.split(/\r?\n/).filter(Boolean);
  return { file: path.basename(file), lines: all.slice(-limit) };
}
