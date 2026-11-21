// Working-set size of the headless browser for the local console.
//
// The console polls every few seconds, so a result is cached; spawning
// tasklist is cheap but not free.

import { execFile } from 'node:child_process';

const CACHE_MS = 10_000;

export function createMemoryProbe({ platform = process.platform, execFileImpl = execFile } = {}) {
  let cache = { pid: 0, mb: 0, at: 0 };

  return async function probe(pid) {
    const id = Number(pid) || 0;
    if (!id || platform !== 'win32') return 0;
    if (cache.pid === id && cache.at && Date.now() - cache.at < CACHE_MS) return cache.mb;
    const stdout = await new Promise((resolve) => {
      execFileImpl(
        'tasklist',
        ['/FI', `PID eq ${id}`, '/FO', 'CSV', '/NH'],
        { windowsHide: true, timeout: 5000 },
        (error, out) => resolve(error ? '' : String(out || '')),
      );
    });
    // "chrome.exe","1234","Console","1","123,456 K"
    const match = /"([\d,]+)\s*K"/.exec(stdout);
    const kb = match ? Number(match[1].replace(/,/g, '')) : 0;
    const mb = kb ? Math.round(kb / 1024) : 0;
    cache = { pid: id, mb, at: Date.now() };
    return mb;
  };
}
