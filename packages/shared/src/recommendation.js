// Client-side random recommendation planning. Everything here is pure and
// deterministic for a given seed so the room can agree on one batch without a
// server or an extra round trip. The computer extension performs the actual X
// lookups; the shared code only decides which sources to ask and how to turn
// their result pools into one balanced, deduplicated list.
import { mediaKey, seenKeysForItem } from './seen.js';
import { isValidItemId, parseItemId } from './media.js';

export const RECOMMEND_MANUAL_LIMIT = 6;
// The playback bar's explore shortcut asks for one explicit explore batch and
// inserts it directly after the current video.
export const RECOMMEND_EXPLORE_NEXT_LIMIT = 6;
export const RECOMMEND_AUTO_LIMIT = 6;
export const RECOMMEND_STARTER_LIMIT = 4;
export const RECOMMEND_INITIAL_TOPICS = 3;
export const RECOMMEND_INITIAL_PER_TOPIC = 3;
export const RECOMMEND_INITIAL_LIMIT = RECOMMEND_INITIAL_TOPICS * RECOMMEND_INITIAL_PER_TOPIC;
export const RECOMMEND_MAX_SOURCES = 3;
export const RECOMMEND_REQUEST_TTL_MS = 70_000;
export const RECOMMEND_BATCH_TTL_MS = 10 * 60_000;
export const RECOMMEND_EXPOSURE_TTL_MS = 15 * 60_000;
export const RECOMMEND_REJECT_TTL_MS = 2 * 60 * 60_000;
export const RECOMMEND_MEMORY_LIMIT = 100;
export const RECOMMEND_MAX_PER_HANDLE = 2;
export const RECOMMEND_TOPIC_LIMIT = 16;
export const RECOMMEND_TOPIC_MAX_LENGTH = 40;

// Explore topics deliberately stay separate from the user's saved interest
// topics: an empty room still has something different to offer, and the list
// is generic enough not to reveal anything about the account.
export const EXPLORE_TOPICS = Object.freeze([
  'cats', 'dogs', 'space', 'football', 'basketball', 'music', 'anime',
  'gaming', 'cooking', 'travel', 'nature', 'dance', 'art', 'cars',
  'science', 'comedy', 'skateboarding', 'satisfying',
]);

const SOURCE_ORDER = ['interest', 'related', 'explore', 'account'];
const MODES = ['mixed', 'similar', 'explore'];
const DEFAULT_MIXED_WEIGHTS = Object.freeze({ interest: 40, related: 30, explore: 30 });

// Mixed weights are user-editable. Anything non-numeric or fully zero falls
// back to the documented default, and each side is bounded to 0–100 so a bad
// saved row cannot dominate the split indefinitely.
function normaliseMixedWeights(weights) {
  if (!weights || typeof weights !== 'object') return { ...DEFAULT_MIXED_WEIGHTS };
  const bound = key => {
    const value = Number(weights[key]);
    return Number.isFinite(value) ? Math.min(100, Math.max(0, value)) : DEFAULT_MIXED_WEIGHTS[key];
  };
  const next = { interest: bound('interest'), related: bound('related'), explore: bound('explore') };
  if (!next.interest && !next.related && !next.explore) return { ...DEFAULT_MIXED_WEIGHTS };
  return next;
}

function sourceRank(kind) {
  const index = SOURCE_ORDER.indexOf(kind);
  return index < 0 ? SOURCE_ORDER.length : index;
}

export function recommendationKeys(item) {
  return seenKeysForItem(item);
}

export function cleanRecommendationTopics(list) {
  const out = [];
  const seen = new Set();
  for (const raw of Array.isArray(list) ? list : []) {
    const topic = String(raw || '')
      .replace(/[\u0000-\u001f\u007f]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, RECOMMEND_TOPIC_MAX_LENGTH);
    if (!topic) continue;
    const key = topic.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(topic);
    if (out.length >= RECOMMEND_TOPIC_LIMIT) break;
  }
  return out;
}

function hashSeed(value) {
  let hash = 0x811c9dc5;
  const text = String(value ?? '');
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

export function recommendationSeed(...parts) {
  return hashSeed(parts.join(':'));
}

export function recommendationRandom(seed) {
  let value = (Number(seed) || 0) >>> 0;
  return function random() {
    value += 0x6d2b79f5;
    let next = value;
    next = Math.imul(next ^ (next >>> 15), next | 1);
    next ^= next + Math.imul(next ^ (next >>> 7), next | 61);
    return ((next ^ (next >>> 14)) >>> 0) / 4294967296;
  };
}

export function recommendationShuffle(items, random = Math.random) {
  const result = Array.isArray(items) ? [...items] : [];
  for (let index = result.length - 1; index > 0; index -= 1) {
    const target = Math.floor(random() * (index + 1));
    [result[index], result[target]] = [result[target], result[index]];
  }
  return result;
}

function largestRemainder(weights, total = 100) {
  const sum = weights.reduce((value, weight) => value + Math.max(0, weight), 0);
  if (!sum) return weights.map(() => 0);
  const exact = weights.map(weight => (Math.max(0, weight) * total) / sum);
  const result = exact.map(Math.floor);
  let left = total - result.reduce((value, part) => value + part, 0);
  const order = exact
    .map((part, index) => ({ index, rest: part - result[index] }))
    .sort((a, b) => b.rest - a.rest || a.index - b.index);
  for (let index = 0; index < order.length && left > 0; index += 1) {
    result[order[index].index] += 1;
    left -= 1;
  }
  return result;
}

// Use one interest slot for a saved topic mentioned in recent favorites.
// Seeded order breaks ties and keeps the remaining slots open to other topics.
function pickInterestTopics(topics, count, random, favorites) {
  const shuffled = recommendationShuffle(cleanRecommendationTopics(topics), random);
  if (!count || shuffled.length <= count || !favorites?.length) return shuffled.slice(0, count);
  const captions = favorites.slice(0, 24).map(item => String(item?.text || '').toLowerCase());
  let preferred = '';
  let best = 0;
  for (const topic of shuffled) {
    const words = topic.toLowerCase();
    const phrase = /^[a-z0-9 ]+$/.test(words)
      ? new RegExp('(?:^|[^a-z0-9_])' + words + '(?![a-z0-9_])')
      : null;
    const score = captions.filter(text => phrase ? phrase.test(text) : text.includes(words)).length;
    if (score > best) { preferred = topic; best = score; }
  }
  return preferred
    ? [preferred, ...shuffled.filter(topic => topic !== preferred).slice(0, count - 1)]
    : shuffled.slice(0, count);
}

// Pick the sources for one recommendation request. The weights are soft
// preferences: sources that are missing (no topics, no current video) give
// their share to the remaining ones instead of asking X for an empty query.
// `weights` overrides the mixed-mode split from the account's saved settings.
export function planRecommendationSources({ topics = [], currentItem = null, mode = 'mixed', seed = 0, weights = null, platform = 'x', availableSites = ['x', 'youtube', 'peertube'], favorites = [] } = {}) {
  const chosenMode = MODES.includes(mode) ? mode : 'mixed';
  const random = recommendationRandom(seed);
  const interestTopics = pickInterestTopics(topics, 2, random, chosenMode === 'mixed' ? favorites : []);

  // A yt:… current item seeds YouTube related; an X snowflake seeds X.
  // Interest/explore sources follow the room's selected playback source.
  const parsedSeed = parseItemId(String(currentItem?.id || ''));
  const seedPlatform = parsedSeed?.platform || 'x';
  const seedId = parsedSeed ? String(currentItem.id) : '';
  const seedHandle = String(currentItem?.handle || '').replace(/[^A-Za-z0-9_]/g, '').slice(0, 30);
  const related = seedId && ((platform === 'mixed' && availableSites.includes(seedPlatform)) || platform === seedPlatform) ? { kind: 'related', seedId, seedHandle } : null;

  const interestKeys = new Set(interestTopics.map(topic => topic.toLowerCase()));
  const explorePool = EXPLORE_TOPICS.filter(topic => !interestKeys.has(topic.toLowerCase()));
  const exploreCount = chosenMode === 'explore' || (!interestTopics.length && !related) ? 2 : 1;
  const exploreTopics = recommendationShuffle(explorePool.length ? explorePool : EXPLORE_TOPICS, random)
    .slice(0, exploreCount);

  const base = chosenMode === 'similar'
    ? { interest: 25, related: 55, explore: 20 }
    : chosenMode === 'explore'
      ? { interest: 20, related: 20, explore: 60 }
      : normaliseMixedWeights(weights);

  if (platform === 'mixed' && !availableSites.length) return [];
  const platforms = platform === 'mixed' ? recommendationShuffle(availableSites, random) : [platform];
  const [interestPlatform, explorePlatform = interestPlatform] = platforms;
  const available = [];
  if (platform === 'mixed' && interestTopics.length >= 2 && !related) {
    const half = Math.floor(base.interest / 2);
    available.push({ kind: 'interest', queries: [interestTopics[0]], platform: interestPlatform, weight: half });
    available.push({ kind: 'interest', queries: [interestTopics[1]], platform: explorePlatform, weight: base.interest - half });
  } else if (interestTopics.length) {
    available.push({ kind: 'interest', queries: interestTopics, platform: interestPlatform, weight: base.interest });
  }
  if (related) available.push({ ...related, weight: base.related });
  available.push({ kind: 'explore', queries: exploreTopics, platform: explorePlatform, weight: base.explore });
  const enabled = available.filter(source => source.weight > 0);
  const shares = largestRemainder(enabled.map(source => source.weight), 100);
  return enabled
    .map((source, index) => ({ ...source, weight: shares[index] }))
    .slice(0, RECOMMEND_MAX_SOURCES);
}

// A new room starts with a small queue instead of one search result. Pick up
// to three saved keywords, ask the extension for roughly three videos per
// keyword, then interleave the candidates across topics before enqueuing
// it. Only saved keywords are used: an account with no keyword buttons keeps
// its previous empty-room start rather than receiving unrelated content.
export function planInitialSources({ topics = [], seed = 0, count = RECOMMEND_INITIAL_TOPICS, platform = 'x', availableSites = ['x', 'youtube', 'peertube'], favorites = [] } = {}) {
  const wanted = Number.isFinite(Number(count))
    ? Math.max(0, Math.floor(Number(count)))
    : RECOMMEND_INITIAL_TOPICS;
  const chosen = pickInterestTopics(topics, wanted, recommendationRandom(seed), favorites);
  const platforms = platform === 'mixed' ? recommendationShuffle(availableSites, recommendationRandom(seed)) : [platform];
  if (!chosen.length || !platforms.length) return [];
  const base = Math.floor(100 / chosen.length);
  const extra = 100 - base * chosen.length;
  return chosen.map((topic, index) => ({
    kind: 'interest',
    topic,
    queries: [topic],
    platform: platforms[index % platforms.length],
    weight: base + (index < extra ? 1 : 0),
  }));
}

function normaliseLimit(limit) {
  const value = Math.floor(Number(limit) || 0);
  if (!value) return RECOMMEND_MANUAL_LIMIT;
  return Math.min(20, Math.max(1, value));
}

function recommendationAuthor(item) {
  const platform = parseItemId(item.id)?.platform;
  const author = platform === 'youtube' ? item.channelId || item.handle : item.handle;
  return author ? `${platform}:${String(author).trim().toLowerCase()}` : '';
}

// A small on-device tie-break for a solo mixed batch. Move at most one
// familiar creator up one slot, preserving the batch's exploration choices.
export function prioritizeFavoriteAuthor(items, favorites) {
  if (!favorites?.length || items.length < 2) return items;
  const preferred = new Set(favorites.slice(0, 24).map(recommendationAuthor).filter(Boolean));
  const authors = items.map(recommendationAuthor);
  for (let index = 1; index < items.length; index += 1) {
    const previous = index - 1;
    if (!preferred.has(authors[index]) || preferred.has(authors[previous])) continue;
    if (items[index].recommendSource?.kind === 'explore' || items[previous].recommendSource?.kind === 'explore') continue;
    if (authors[index] === authors[index - 2] || authors[previous] === authors[index + 1]) continue;
    const ranked = [...items];
    [ranked[previous], ranked[index]] = [ranked[index], ranked[previous]];
    return ranked;
  }
  return items;
}

function cleanPool(pool, index, seed) {
  const kind = SOURCE_ORDER.includes(pool?.kind) ? pool.kind : '';
  if (!kind) return null;
  const topic = String(pool?.topic || '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, RECOMMEND_TOPIC_MAX_LENGTH);
  const random = recommendationRandom(hashSeed(`${seed}:${kind}:${topic}:${index}`));
  const seen = new Set();
  const items = [];
  for (const item of recommendationShuffle(pool?.items, random)) {
    const id = String(item?.id || '');
    if (!isValidItemId(id) || seen.has(id)) continue;
    seen.add(id);
    items.push(item);
  }
  if (!items.length) return null;
  return {
    kind,
    topic,
    weight: Math.max(0, Number(pool.weight ?? 1) || 0),
    index,
    items,
  };
}

// Turn per-source result pools into one batch. Quotas follow the source
// weights (largest remainder), then bounded refill fills the batch from
// whatever is still available. IDs and media variants are deduplicated, the
// same author is capped at `maxPerHandle` items, and no single known topic may
// take more than half while alternatives are available.
export function selectRecommendations(pools, { limit = RECOMMEND_MANUAL_LIMIT, seed = 0, maxPerHandle = RECOMMEND_MAX_PER_HANDLE } = {}) {
  const max = normaliseLimit(limit);
  const handleCap = Math.min(10, Math.max(1, Math.floor(Number(maxPerHandle) || RECOMMEND_MAX_PER_HANDLE)));
  const cleaned = (Array.isArray(pools) ? pools : [])
    .map((pool, index) => cleanPool(pool, index, seed))
    .filter(pool => pool && pool.weight > 0);
  if (!cleaned.length) return { items: [], counts: {}, rawCount: 0 };

  const quotas = largestRemainder(cleaned.map(pool => pool.weight), max);
  const rawCount = cleaned.reduce((sum, pool) => sum + pool.items.length, 0);
  const selected = new Map(cleaned.map(pool => [pool.index, []]));
  const usedKeys = new Set();
  const handleCounts = new Map();
  const topicCounts = new Map();
  const topicKey = pool => pool.topic.toLowerCase();
  const topicCap = Math.ceil(max / 2);

  function take(pool, relaxTopic = false) {
    const topic = topicKey(pool);
    if (!relaxTopic && topic && (topicCounts.get(topic) || 0) >= topicCap) return false;
    const bucket = selected.get(pool.index);
    for (let index = 0; index < pool.items.length; index += 1) {
      const item = pool.items[index];
      const keys = recommendationKeys(item);
      if (keys.some(key => usedKeys.has(key))) continue;
      const handle = recommendationAuthor(item);
      if (handle && (handleCounts.get(handle) || 0) >= handleCap) continue;
      pool.items.splice(index, 1);
      for (const key of keys) usedKeys.add(key);
      if (handle) handleCounts.set(handle, (handleCounts.get(handle) || 0) + 1);
      if (topic) topicCounts.set(topic, (topicCounts.get(topic) || 0) + 1);
      bucket.push(item);
      return true;
    }
    return false;
  }

  for (let index = 0; index < cleaned.length; index += 1) {
    const quota = quotas[index] || 0;
    for (let count = 0; count < quota; count += 1) {
      if (!take(cleaned[index])) break;
    }
  }

  // Bounded refill. A pool that could not meet its quota gives the remainder
  // to pools that still have eligible items, in deterministic weight order.
  const refillOrder = [...cleaned].sort((a, b) => b.weight - a.weight || a.index - b.index);
  let total = [...selected.values()].reduce((count, bucket) => count + bucket.length, 0);
  for (const relaxTopic of [false, true]) {
    while (total < max) {
      const before = total;
      for (const pool of refillOrder) {
        if (total >= max) break;
        if (take(pool, relaxTopic)) total += 1;
      }
      if (total === before) break;
    }
  }

  // Interleave the selected items so one source does not own a long prefix.
  // Prefer a different author whenever one remains.
  const buckets = cleaned
    .map(pool => ({ pool, items: selected.get(pool.index) }))
    .filter(entry => entry.items.length);
  const order = [...buckets].sort((a, b) => {
    const quotaA = quotas[cleaned.indexOf(a.pool)] || 0;
    const quotaB = quotas[cleaned.indexOf(b.pool)] || 0;
    return quotaB - quotaA || sourceRank(a.pool.kind) - sourceRank(b.pool.kind) || a.pool.index - b.pool.index;
  });
  const items = [];
  let cursor = 0;
  let lastHandle = '';
  while (items.length < total) {
    // Look inside each bucket as well: a single healthy source may offer
    // several creators even when the other sources are exhausted.
    let pickedEntry;
    let pickedIndex;
    let entryIndex;
    for (let attempt = 0; attempt < order.length; attempt += 1) {
      const index = (cursor + attempt) % order.length;
      const entry = order[index];
      if (!entry.items.length) continue;
      const different = entry.items.findIndex(item => !lastHandle || recommendationAuthor(item) !== lastHandle);
      if (!pickedEntry || different >= 0) {
        pickedEntry = entry;
        pickedIndex = Math.max(0, different);
        entryIndex = index;
      }
      if (different >= 0) break;
    }
    if (!pickedEntry) break;
    cursor = (entryIndex + 1) % order.length;
    const [picked] = pickedEntry.items.splice(pickedIndex, 1);
    lastHandle = recommendationAuthor(picked);
    items.push({
      ...picked,
      recommendSource: { kind: pickedEntry.pool.kind, topic: pickedEntry.pool.topic },
    });
  }

  const counts = {};
  for (const item of items) {
    const kind = item.recommendSource?.kind || 'other';
    counts[kind] = (counts[kind] || 0) + 1;
  }
  return { items, counts, rawCount };
}

// Exposure and explicit rejection live in a small local ring. Both are
// recommendations-only memory: they never mark a video watched and never feed
// the shared seen Bloom.
export function pruneCooldown(records, now, ttl = RECOMMEND_EXPOSURE_TTL_MS, limit = RECOMMEND_MEMORY_LIMIT) {
  const at = Number(now) || 0;
  const cutoff = at - Math.max(0, Number(ttl) || 0);
  const newest = Math.max(0, Math.floor(Number(limit) || RECOMMEND_MEMORY_LIMIT));
  const byKey = new Map();
  for (const record of Array.isArray(records) ? records : []) {
    const key = typeof record?.key === 'string' ? record.key.slice(0, 200) : '';
    const stamp = Number(record?.at);
    if (!key || !Number.isFinite(stamp)) continue;
    if (stamp <= cutoff || stamp > at + 60_000) continue;
    const previous = byKey.get(key);
    if (!previous || stamp > previous.at) byKey.set(key, { key, at: stamp });
  }
  return [...byKey.values()].sort((a, b) => a.at - b.at).slice(-newest);
}

export function addCooldown(records, keys, now, ttl = RECOMMEND_EXPOSURE_TTL_MS, limit = RECOMMEND_MEMORY_LIMIT) {
  const stamp = Number(now) || 0;
  const additions = [];
  for (const key of Array.isArray(keys) ? keys : []) {
    if (typeof key === 'string' && key) additions.push({ key: key.slice(0, 200), at: stamp });
  }
  return additions.length
    ? pruneCooldown([...(Array.isArray(records) ? records : []), ...additions], stamp, ttl, limit)
    : pruneCooldown(records, stamp, ttl, limit);
}

export function cooldownKeys(records) {
  const keys = [];
  for (const record of Array.isArray(records) ? records : []) {
    if (record?.key && typeof record.key === 'string') keys.push(record.key);
  }
  return [...new Set(keys)];
}

export function recommendationSourceLabel(source, platform) {
  const kind = source?.kind;
  const topic = String(source?.topic || '').trim();
  if (kind === 'interest') return topic ? `兴趣 · ${topic}` : '兴趣';
  if (kind === 'related') return '相似视频';
  if (kind === 'account') return platform === 'douyin' ? '抖音账号首页' : 'B 站账号首页';
  if (kind === 'explore') return topic ? `探索 · ${topic}` : '探索';
  return '推荐';
}

// Kept for callers that want the diagnostic key without importing seen.js.
export function recommendationMediaKey(item) {
  return mediaKey(item);
}
