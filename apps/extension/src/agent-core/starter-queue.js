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
  const refills = new Map();
  const retryAfter = new Map();

  const restored = storage.get(KEY).then(data => {
    const saved = data[KEY];
    if (saved?.serverUrl !== serverUrl) return;
    revision = saved.revision;
    queue = saved.queue || [];
    recent = saved.recent || [];
  }).catch(() => {});

  function persist() {
    const state = { serverUrl, revision, queue: queue.slice(), recent: recent.slice() };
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
      retryAfter.clear();
    }
    const cutoff = now() - FRESH_MS;
    queue = queue.filter(entry => entry.at > cutoff);
    recent = recent.filter(entry => entry.at > cutoff);
    return value;
  }

  function refill(value, platforms) {
    const generation = revision;
    return platforms.map(platform => {
      if (queue.filter(entry => entry.item.platform === platform).length >= TARGET) return;
      if (refills.has(platform)) return refills.get(platform);
      if ((retryAfter.get(platform) || 0) > now()) return;
      const job = (async () => {
        const excludeIds = queue.map(entry => entry.item.id);
        const items = await resolver.starterCandidates(platform, siteSettings(value, platform), excludeIds);
        if (revision !== generation) return;
        const reserved = new Set(queue.map(entry => mediaKey(entry.item) || entry.item.id));
        const lastServed = new Map(recent.map(entry => [entry.key || entry.id, entry.at]));
        const candidates = items.map(cleanFeedItem).filter(item => item?.platform === platform)
          .map(item => ({ item, key: mediaKey(item) || item.id }))
          .sort((a, b) => (lastServed.get(a.key) || 0) - (lastServed.get(b.key) || 0));
        let added = 0;
        let capacity = TARGET - queue.filter(entry => entry.item.platform === platform).length;
        for (const { item, key } of candidates) {
          if (capacity <= 0) break;
          if (reserved.has(key)) continue;
          reserved.add(key);
          queue.push({ at: now(), item });
          added++;
          capacity--;
        }
        if (added) await persist();
        else retryAfter.set(platform, now() + RETRY_MS);
      })().catch(() => {
        if (revision === generation) retryAfter.set(platform, now() + RETRY_MS);
      }).finally(() => refills.delete(platform));
      refills.set(platform, job);
      return job;
    }).filter(Boolean);
  }

  async function warm() {
    const value = await currentSettings();
    await Promise.all(refill(value, await resolver.availableSites(value)));
  }

  function shift(platform, excludeIds, excludeFilters, value) {
    const index = queue.findIndex(({ item }) => {
      if ((platform !== 'mixed' && item.platform !== platform) || !siteSettings(value, item.platform).enabled || excludeIds.includes(item.id)) return false;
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
    async take(platform, excludeIds, excludeFilters, limit = RECOMMEND_STARTER_LIMIT) {
      const value = await currentSettings();
      let item = shift(platform, excludeIds, excludeFilters, value);
      if (!item) {
        const pending = new Set(platform === 'mixed' ? refills.values() : [refills.get(platform)].filter(Boolean));
        while (!item && pending.size) {
          await Promise.race([...pending].map(job => job.then(() => pending.delete(job))));
          item = shift(platform, excludeIds, excludeFilters, value);
        }
      }
      if (!item) return [];
      const items = [item];
      while (items.length < limit) {
        const next = shift(platform, excludeIds, excludeFilters, value);
        if (!next) break;
        items.push(next);
      }
      await persist();
      return items;
    },
  };
}
