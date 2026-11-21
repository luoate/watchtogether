// Local persistence for the daemon.
//
// `local` is the durable JSON file (computer token, room keys, cached X
// operation ids); `session` is process memory and disappears on restart. Both
// expose the small async subset of the chrome.storage API that the shared
// computer/agent code expects.

import fs from 'node:fs';
import path from 'node:path';

import { writeFileAtomic } from './config.js';

export class JsonFileStore {
  constructor({ filePath, logger = null, debounceMs = 250 } = {}) {
    this.filePath = filePath;
    this.logger = logger;
    this.debounceMs = debounceMs;
    this.data = {};
    this.loaded = false;
    this.timer = null;
  }

  load() {
    if (this.loaded) return this;
    this.loaded = true;
    try {
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw);
      this.data = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        this.logger?.warn('state file unreadable, starting empty', {
          file: this.filePath,
          message: error?.message,
        });
        try {
          fs.renameSync(this.filePath, `${this.filePath}.corrupt-${Date.now()}`);
        } catch {
          // Keep the original file if it cannot be moved.
        }
      }
      this.data = {};
    }
    return this;
  }

  async get(keys) {
    this.load();
    if (keys === null || keys === undefined) return { ...this.data };
    const wanted = Array.isArray(keys) ? keys : [keys];
    const out = {};
    for (const key of wanted) {
      if (key in this.data) out[key] = this.data[key];
    }
    return out;
  }

  async set(items) {
    this.load();
    Object.assign(this.data, items || {});
    this.scheduleFlush();
  }

  async remove(keys) {
    this.load();
    const wanted = Array.isArray(keys) ? keys : [keys];
    for (const key of wanted) delete this.data[key];
    this.scheduleFlush();
  }

  scheduleFlush() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      try {
        this.flushSync();
      } catch (error) {
        this.logger?.error('state flush failed', { message: error?.message });
      }
    }, this.debounceMs);
    this.timer.unref?.();
  }

  flushSync() {
    if (!this.loaded) return;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    writeFileAtomic(this.filePath, `${JSON.stringify(this.data, null, 2)}\n`, { mode: 0o600 });
  }
}

export class MemoryStore {
  constructor(initial = {}) {
    this.data = { ...initial };
  }

  async get(keys) {
    if (keys === null || keys === undefined) return { ...this.data };
    const wanted = Array.isArray(keys) ? keys : [keys];
    const out = {};
    for (const key of wanted) {
      if (key in this.data) out[key] = this.data[key];
    }
    return out;
  }

  async set(items) {
    Object.assign(this.data, items || {});
  }

  async remove(keys) {
    const wanted = Array.isArray(keys) ? keys : [keys];
    for (const key of wanted) delete this.data[key];
  }

  snapshot() {
    return { ...this.data };
  }
}

export function createStorage({ dataDir, logger = null }) {
  const local = new JsonFileStore({
    filePath: path.join(dataDir, 'state.json'),
    logger,
  });
  local.load();
  const session = new MemoryStore();
  return {
    local,
    session,
    flush: () => local.flushSync(),
  };
}
