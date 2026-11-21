// Minimal StorageAdapter for runtimes without chrome.storage. `local` is
// meant to be durable and `session` is process memory; callers that need
// persistence pass their own adapter instead.

function memoryArea(map) {
  return {
    async get(keys) {
      if (keys === null || keys === undefined) return { ...map };
      const wanted = Array.isArray(keys) ? keys : [keys];
      const out = {};
      for (const key of wanted) {
        if (map.has(key)) out[key] = map.get(key);
      }
      return out;
    },
    async set(items) {
      for (const [key, value] of Object.entries(items || {})) map.set(key, value);
    },
    async remove(keys) {
      const wanted = Array.isArray(keys) ? keys : [keys];
      for (const key of wanted) map.delete(key);
    },
  };
}

export function createMemoryStorage(initial = {}) {
  const local = new Map(Object.entries(initial));
  const session = new Map();
  return { local: memoryArea(local), session: memoryArea(session) };
}
