// Verifies the browser-side favorites shelf and keyword buttons without a DOM.
// Both modules only touch localStorage inside their load/persist functions, so
// a tiny in-memory stand-in is enough.
import {
  FAVORITES_LIMIT,
  cleanFavorites,
  favoriteQueueBatch,
  loadFavorites,
  mergeFavorites,
  persistFavorites,
  removeFavorite,
  toggleFavorite,
} from '../apps/web/src/favorites.js';
import {
  TOPIC_LIMIT,
  addTopic,
  cleanTopics,
  loadTopics,
  mergeTopics,
  normalizeTopic,
  persistTopics,
  removeTopic,
} from '../apps/web/src/topics.js';
import {
  libraryPayloadFits,
  loadLibraryMeta,
  openLibrary,
  saveLibraryMeta,
  sealLibrary,
} from '../apps/web/src/library-sync.js';
import {
  LIBRARY_CIPHERTEXT_MAX,
  cleanLibraryPayload,
  isLibraryKind,
} from '../packages/shared/src/library.js';

const store = new Map();
globalThis.localStorage = {
  getItem: (key) => (store.has(key) ? store.get(key) : null),
  setItem: (key, value) => store.set(key, String(value)),
  removeItem: (key) => store.delete(key),
};

let passed = 0;
function assert(condition, message) {
  if (!condition) throw new Error(message);
  passed += 1;
}

function item(id, text = 'a video', variants = 2) {
  return {
    id,
    handle: 'user',
    text,
    poster: 'https://pbs.twimg.com/poster.jpg',
    aspect: 1.2,
    variants: Array.from({ length: variants }, (_, index) => ({
      url: `https://video.twimg.com/${id}/${index}.mp4`,
      bitrate: 100 + index,
    })),
  };
}

// 1. Toggle adds newest first, removes on the second call.
{
  let list = [];
  const first = toggleFavorite(list, item('123456'));
  assert(first.changed && first.added, 'a valid item is added');
  assert(first.favorites.length === 1, 'one favorite after add');
  assert(first.favorites[0].variants[0].bitrate === 101, 'variants keep their order');

  const second = toggleFavorite(first.favorites, item('234567'));
  assert(second.favorites[0].id === '234567', 'the newest favorite is first');

  const removed = toggleFavorite(second.favorites, item('123456'));
  assert(removed.changed && !removed.added, 'the second toggle removes');
  assert(removed.favorites.map((entry) => entry.id).join(',') === '234567', 'only the target is removed');
}

// 2. Invalid items and unsafe URLs never enter the shelf.
{
  const bad = toggleFavorite([], { id: 'nope', variants: [{ url: 'https://evil.example/x.mp4' }] });
  assert(!bad.changed && bad.favorites.length === 0, 'invalid favorites are rejected');
  const mixed = toggleFavorite([], {
    ...item('345678'),
    poster: 'https://evil.example/p.jpg',
    variants: [
      { url: 'https://evil.example/x.mp4', bitrate: 99 },
      { url: 'https://video.twimg.com/345678/ok.mp4', bitrate: 50 },
    ],
  });
  assert(mixed.favorites[0].poster === '', 'unsafe posters are dropped');
  assert(mixed.favorites[0].variants.length === 1, 'unsafe variant URLs are dropped');
}

// 3. The shelf is per account and survives a reload.
{
  const list = [item('456789')];
  assert(persistFavorites('u-a', list), 'favorites persist');
  assert(loadFavorites('u-a').length === 1, 'favorites load for the same account');
  assert(loadFavorites('u-b').length === 0, 'other accounts see their own empty shelf');
  removeFavorite(list, '456789');
  assert(list.length === 1, 'removeFavorite is pure and leaves the input untouched');
  assert(removeFavorite(list, '456789').length === 0, 'removeFavorite drops the id');
}

// 4. The queue batch stays inside the 64 KiB encrypted message budget and
//    respects the queue cap.
{
  const many = Array.from({ length: FAVORITES_LIMIT }, (_, index) => item(
    String(500000 + index),
    'x'.repeat(900),
    8,
  ));
  const batch = favoriteQueueBatch(many, 100);
  const bytes = new TextEncoder().encode(JSON.stringify({
    type: 'queue:set',
    items: batch,
    selectItemId: batch[0]?.id || '',
  })).length;
  assert(batch.length > 0, 'a full shelf still yields a queue batch');
  assert(batch.length < many.length, 'an oversized shelf is cut to fit');
  assert(bytes < 64 * 1024, 'the queue event stays under the envelope limit');
  assert(new Set(batch.map((entry) => entry.id)).size === batch.length, 'the batch has no duplicates');

  const capped = favoriteQueueBatch(many.slice(0, 5), 3);
  assert(capped.length === 3, 'the queue cap is honored');
}

// 5. Keyword buttons: trim, dedupe, cap, persist and remove.
{
  assert(normalizeTopic('  猫  视频 \n') === '猫 视频', 'topics are trimmed and collapsed');
  const clean = loadTopics('u-a');
  assert(clean.length === 0, 'a fresh account has no topic buttons');

  const added = addTopic([], '  猫  ');
  assert(added.added && added.topics[0] === '猫', 'a topic is added');
  const duplicate = addTopic(added.topics, '猫');
  assert(!duplicate.added && duplicate.reason === 'duplicate', 'topics dedupe case-insensitively');

  let list = added.topics;
  for (let index = 0; index < TOPIC_LIMIT + 5; index += 1) {
    list = addTopic(list, `k${index}`).topics;
  }
  assert(list.length === TOPIC_LIMIT, 'topics are capped');

  assert(persistTopics('u-a', list), 'topics persist');
  assert(loadTopics('u-a').length === TOPIC_LIMIT, 'topics load for the same account');
  assert(loadTopics('u-b').length === 0, 'topic buttons are per account');
  assert(removeTopic(list, list[0]).length === TOPIC_LIMIT - 1, 'a topic is removed');
}

// 6. Merge helpers keep the local order first and drop duplicate ids/topics.
{
  const merged = mergeFavorites([item('111111')], [item('222222'), item('111111')]);
  assert(merged.map((entry) => entry.id).join(',') === '111111,222222', 'favorites merge keeps order and dedupes');
  assert(cleanFavorites(merged).length === 2, 'cleanFavorites is stable on merged input');

  const topics = mergeTopics(['猫'], ['狗', '猫']);
  assert(topics.join(',') === '猫,狗', 'topics merge keeps order and dedupes');
  assert(cleanTopics(topics).length === 2, 'cleanTopics is stable on merged input');
}

// 7. The built-in fixed key needs no per-device setup: records sealed in one
//    call open in another, which is what a second device experiences.
{
  const sealedFavorites = await sealLibrary('u-device', 'favorites', [item('111111')]);
  const sealedTopics = await sealLibrary('u-device', 'topics', ['猫']);
  const openedFavorites = await openLibrary('u-device', 'favorites', sealedFavorites);
  const openedTopics = await openLibrary('u-device', 'topics', sealedTopics);
  assert(openedFavorites[0].id === '111111', 'favorites open without any key input');
  assert(openedTopics[0] === '猫', 'topics open without any key input');
  assert(JSON.stringify(await openLibrary('u-device', 'favorites', sealedFavorites))
    === JSON.stringify(openedFavorites), 'the same record opens repeatedly');
  assert(saveLibraryMeta('u-device', { favoritesAt: 1700000000000 }), 'sync metadata persists');
  assert(Number(loadLibraryMeta('u-device').favoritesAt) === 1700000000000, 'sync metadata loads');
  assert(loadLibraryMeta('u-other').favoritesAt === undefined, 'sync metadata is per account');
}

// 8. Sealing binds ciphertext to the account and kind, compresses large JSON,
//    and refuses tampered payloads.
{
  const list = [item('111111', 'x'.repeat(6000), 8)];
  const sealed = await sealLibrary('u-test', 'favorites', list);
  assert(sealed.v === 1 && typeof sealed.ct === 'string', 'sealed payload has a version and ciphertext');
  assert(libraryPayloadFits(sealed), 'a full favorite seals within the server cap');
  assert(!libraryPayloadFits({ ...sealed, ct: 'B'.repeat(LIBRARY_CIPHERTEXT_MAX + 1) }),
    'an oversized ciphertext is reported as not fitting');
  if (typeof CompressionStream === 'function') {
    assert(sealed.zip === 'gzip', 'compressible library data is gzip-marked');
  }
  const opened = await openLibrary('u-test', 'favorites', sealed);
  assert(opened.length === 1 && opened[0].id === '111111', 'sealing round-trips the favorite');

  let rejected = false;
  try { await openLibrary('u-test', 'topics', sealed); } catch { rejected = true; }
  assert(rejected, 'the kind is bound into the ciphertext');

  rejected = false;
  try { await openLibrary('u-other', 'favorites', sealed); } catch { rejected = true; }
  assert(rejected, 'the account is bound into the ciphertext');

  rejected = false;
  const tampered = { ...sealed, ct: `${sealed.ct[0] === 'A' ? 'B' : 'A'}${sealed.ct.slice(1)}` };
  try { await openLibrary('u-test', 'favorites', tampered); } catch { rejected = true; }
  assert(rejected, 'tampered ciphertext is rejected');
}

// 9. Shared validation accepts the browser envelope and rejects malformed or
//    oversized records before they reach D1.
{
  assert(isLibraryKind('favorites') && isLibraryKind('topics'), 'known library kinds are accepted');
  assert(!isLibraryKind('chat'), 'room event kinds are not library records');
  const payload = { v: 1, iv: 'A'.repeat(16), ct: 'B'.repeat(64) };
  assert(cleanLibraryPayload(payload)?.ct === payload.ct, 'a valid envelope passes validation');
  assert(cleanLibraryPayload({ ...payload, iv: 'short' }) === null, 'a short nonce is rejected');
  assert(cleanLibraryPayload({ ...payload, ct: 'not base64url !' }) === null, 'non-base64url ciphertext is rejected');
  assert(cleanLibraryPayload({ ...payload, zip: 'br' }) === null, 'unknown compression is rejected');
  assert(cleanLibraryPayload({ ...payload, ct: 'B'.repeat(LIBRARY_CIPHERTEXT_MAX + 1) }) === null,
    'ciphertext over the cap is rejected');
  assert(cleanLibraryPayload({ ...payload, zip: 'gzip' })?.zip === 'gzip', 'gzip is kept on a valid envelope');
}

console.log(`library-check: ${passed} assertions passed`);