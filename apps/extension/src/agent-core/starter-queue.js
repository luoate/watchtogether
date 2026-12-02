import { cleanFeedItem, mediaKey, RECOMMEND_STARTER_LIMIT, siteSettings } from '../shared.js';

const KEY = 'wtStarterQueue';
const TARGET = RECOMMEND_STARTER_LIMIT;
const FRESH_MS = 30 * 60_000;
const RETRY_MS = 60_000;

export function createStarterQueue({ storage, serverUrl, settings, resolver, now }) {
  let revision = '';
  let queue = [];
  let recent = [];
  let writes = Promise.resolve();
  let refillJob;
  let retryAt = 0;
  let enabled = true;
  let lastRefillAt = 0;
  let lastResult = '';

  const restored = storage.get(KEY).then(data => {
    const saved = data[KEY];
    if (saved?.serverUrl !== serverUrl) return;
    revision = saved.revision;
    queue = (saved.queue || []).filter(entry => entry.item?.platform === 'x').slice(0, TARGET);
    recent = saved.recent || [];
    lastRefillAt = saved.lastRefillAt || 0;
  }).catch(() => {});

  function persist() {
    const state = { serverUrl, revision, queue: queue.slice(), recent: recent.slice(), lastRefillAt };
    writes = writes.catch(() => {}).then(() => storage.set({ [KEY]: state }));
    return writes.catch(() => {});
  }

  async function currentSettings() {
    await restored;
    const value = await settings.load();
    const next = JSON.stringify(value);
    if (next !== revision) {
      revision = next;
      queue = [];
      retryAt = 0;
      lastResult = '';
    }
    const cutoff = now() - FRESH_MS;
    queue = queue.filter(entry => entry.at > cutoff);
    recent = recent.filter(entry => entry.at > cutoff);
    const profile = siteSettings(value, 'x');
    enabled = profile.enabled;
    return profile;
  }

  function refill(profile) {
    const generation = revision;
    if (refillJob) return refillJob;
    if (!enabled || queue.length >= TARGET || retryAt > now()) return;
    refillJob = (async () => {
      const excludeIds = queue.map(entry => entry.item.id);
      const items = await resolver.starterCandidates('x', profile, excludeIds);
      if (revision !== generation) return;
      const reserved = new Set(queue.map(entry => mediaKey(entry.item) || entry.item.id));
      const lastServed = new Map(recent.map(entry => [entry.key || entry.id, entry.at]));
      const candidates = items.map(cleanFeedItem).filter(item => item?.platform === 'x')
        .map(item => ({ item, key: mediaKey(item) || item.id }))
        .sort((a, b) => (lastServed.get(a.key) || 0) - (lastServed.get(b.key) || 0));
      let added = 0;
      let capacity = TARGET - queue.length;
      for (const { item, key } of candidates) {
        if (capacity <= 0) break;
        if (reserved.has(key)) continue;
        reserved.add(key);
        queue.push({ at: now(), item });
        added++;
        capacity--;
      }
      if (added) {
        lastRefillAt = now();
        lastResult = '';
        await persist();
      } else {
        lastResult = 'empty';
        retryAt = now() + RETRY_MS;
      }
    })().catch(() => {
      if (revision !== generation) return;
      lastResult = 'error';
      retryAt = now() + RETRY_MS;
    }).finally(() => { refillJob = null; });
    return refillJob;
  }

  async function warm() {
    await refill(await currentSettings());
  }

  function shift(excludeIds, excludeFilters) {
    const index = queue.findIndex(({ item }) => {
      if (excludeIds.includes(item.id)) return false;
      const key = mediaKey(item);
      return !excludeFilters.some(filter => filter.has(item.id) || (key && filter.has('m:' + key)));
    });
    if (index < 0) return null;
    const [{ item }] = queue.splice(index, 1);
    recent = [...recent, { at: now(), id: item.id, key: mediaKey(item) }].slice(-120);
    return item;
  }

  return {
    warm,
    async snapshot() {
      await currentSettings();
      return {
        enabled, target: TARGET, refilling: Boolean(refillJob), lastRefillAt, lastResult, retryAt,
        items: enabled ? queue.map(({ item, at }) => ({ id: item.id, author: item.handle, text: item.text, addedAt: at })) : [],
      };
    },
    async take(platform, excludeIds, excludeFilters, limit = RECOMMEND_STARTER_LIMIT) {
      if (platform !== 'mixed' && platform !== 'x') return [];
      await currentSettings();
      if (!enabled) return [];
      let item = shift(excludeIds, excludeFilters);
      if (!item && refillJob) {
        await refillJob;
        if (enabled) item = shift(excludeIds, excludeFilters);
      }
      if (!item) return [];
      const items = [item];
      while (items.length < limit) {
        const next = shift(excludeIds, excludeFilters);
        if (!next) break;
        items.push(next);
      }
      await persist();
      return items;
    },
  };
}
