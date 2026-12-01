import assert from 'node:assert/strict';
import { MSG } from '@wt/shared';
import {
  RECOMMEND_AUTO_LIMIT,
  RECOMMEND_BATCH_TTL_MS,
  RECOMMEND_EXPLORE_NEXT_LIMIT,
  RECOMMEND_EXPOSURE_TTL_MS,
  RECOMMEND_INITIAL_LIMIT,
  RECOMMEND_INITIAL_TOPICS,
  RECOMMEND_MANUAL_LIMIT,
  RECOMMEND_MAX_PER_HANDLE,
  RECOMMEND_MAX_SOURCES,
  RECOMMEND_REJECT_TTL_MS,
  RECOMMEND_REQUEST_TTL_MS,
  addCooldown,
  cooldownKeys,
  planInitialSources,
  planRecommendationSources,
  prioritizeFavoriteAuthor,
  pruneCooldown,
  recommendationKeys,
  recommendationSeed,
  recommendationSourceLabel,
  selectRecommendations,
} from '../packages/shared/src/recommendation.js';
import { eventFields } from '../apps/web/src/room-sync.js';
import {
  acceptRecommendationAction,
  acceptRecommendationRequest,
  acceptRecommendationResult,
  acceptRecommendationSettings,
  createRecommendationState,
  failRecommendation,
  loadRecommendationMemory,
  recommendationCooldownBloom,
  recommendationCooldownKeys,
  recordRecommendationExposure,
  recordRecommendationRejection,
  saveRecommendationMemory,
} from '../apps/web/src/recommendation-state.js';

const now = Date.now();
const version = (counter, actor = 'a') => ({ counter, actor });
const vid = (id, media = id, handle = `user${id}`) => ({
  id: String(id),
  handle,
  text: `video ${id}`,
  variants: [{ url: `https://video.twimg.com/ext_tw_video/${media}/pu/vid/720/${id}.mp4` }],
});

// Source planning stays within the three source kinds, shares one deterministic
// plan from the same seed, and drops sources that cannot be queried.
const topics = ['Cats', 'space', 'jazz', '  cats  '];
const planA = planRecommendationSources({
  topics,
  currentItem: { id: '123456', handle: 'seed_user' },
  mode: 'mixed',
  seed: 7,
});
const planB = planRecommendationSources({
  topics,
  currentItem: { id: '123456', handle: 'seed_user' },
  mode: 'mixed',
  seed: 7,
});
assert.deepEqual(planA, planB);
assert(planA.length <= RECOMMEND_MAX_SOURCES);
assert.equal(planA.reduce((sum, source) => sum + source.weight, 0), 100);
assert.deepEqual(planA.map(source => source.kind).sort(), ['explore', 'interest', 'related']);
const related = planA.find(source => source.kind === 'related');
assert.equal(related.seedId, '123456');
assert.equal(related.seedHandle, 'seed_user');
const interest = planA.find(source => source.kind === 'interest');
assert.equal(interest.queries.length, 2);
assert(interest.queries.every(topic => topic.toLowerCase() !== 'cats' || topic === 'Cats'));
const explore = planA.find(source => source.kind === 'explore');
assert(explore.queries.every(topic => !interest.queries.map(value => value.toLowerCase()).includes(topic.toLowerCase())));

// The account's saved mixed weights replace the built-in 40:30:30 split; an
// all-zero set falls back instead of starving the planner.
const weighted = planRecommendationSources({
  topics: ['cats'],
  currentItem: { id: '123456', handle: 'seed_user' },
  mode: 'mixed',
  seed: 7,
  weights: { interest: 60, related: 20, explore: 20 },
});
assert.deepEqual(weighted.map(source => [source.kind, source.weight]),
  [['interest', 60], ['related', 20], ['explore', 20]]);
const zeroWeights = planRecommendationSources({
  topics: ['cats'],
  currentItem: { id: '123456' },
  mode: 'mixed',
  seed: 7,
  weights: { interest: 0, related: 0, explore: 0 },
});
assert.deepEqual(zeroWeights.map(source => source.weight), [40, 30, 30]);

const personalTopics = ['爵士', 'cats', 'space', 'cooking', 'travel', 'skate'];
for (let seed = 1; seed <= 16; seed++) {
  const options = { topics: personalTopics, favorites: [{ text: '今晚的爵士音乐会' }], seed };
  const personal = planRecommendationSources(options).find(source => source.kind === 'interest');
  assert.equal(personal.queries[0], '爵士');
  assert.notEqual(personal.queries[1], '爵士');
  assert.equal(planInitialSources(options)[0].topic, '爵士');
}
for (const [platform, currentItem] of [['x', { id: 'yt:abcdefghijk' }], ['youtube', { id: '123456' }]]) {
  const plan = planRecommendationSources({ platform, currentItem, topics, mode: 'mixed' });
  assert(plan.every(source => source.platform === platform && source.kind !== 'related'));
}
for (let seed = 0; seed < 12; seed++) {
  const options = { topics: ['art', 'space', 'dogs', 'music'], seed };
  assert.deepEqual(planRecommendationSources({ ...options, favorites: [{ text: 'a party' }] }),
    planRecommendationSources(options));
}
const onlyInterest = planRecommendationSources({ topics, currentItem: { id: '123456' },
  weights: { interest: 100, related: 0, explore: 0 } });
assert.deepEqual(onlyInterest.map(source => [source.kind, source.weight]), [['interest', 100]]);

const cold = planRecommendationSources({ topics: [], currentItem: null, mode: 'mixed', seed: 3 });
assert.deepEqual(cold.map(source => source.kind), ['explore']);
assert.equal(cold[0].queries.length, 2);
assert.equal(cold[0].weight, 100);
const quick = planRecommendationSources({ topics: [], currentItem: null, mode: 'explore', seed: 3 });
assert.deepEqual(quick.map(source => source.kind), ['explore']);
assert.equal(quick[0].weight, 100);
assert(RECOMMEND_EXPLORE_NEXT_LIMIT >= 1 && RECOMMEND_EXPLORE_NEXT_LIMIT <= RECOMMEND_MANUAL_LIMIT);
assert.equal(RECOMMEND_EXPLORE_NEXT_LIMIT, 6);
assert.equal(planRecommendationSources({
  topics: ['cats'], currentItem: null, mode: 'explore', seed: 9,
}).find(source => source.kind === 'explore').weight, 75);
assert.equal(planRecommendationSources({
  topics: [], currentItem: { id: 'not-a-tweet' }, mode: 'similar', seed: 2,
}).some(source => source.kind === 'related'), false);

// A new room draws up to three saved keywords, one query each, and splits the
// batch evenly so the extension returns roughly three videos per keyword.
const initialTopics = ['cats', 'space', 'jazz', 'cats'];
const initialA = planInitialSources({ topics: initialTopics, seed: 21 });
const initialB = planInitialSources({ topics: initialTopics, seed: 21 });
assert.deepEqual(initialA, initialB);
assert.equal(initialA.length, RECOMMEND_INITIAL_TOPICS);
assert.equal(new Set(initialA.map(source => source.topic)).size, RECOMMEND_INITIAL_TOPICS);
assert(initialA.every(source => source.kind === 'interest'
  && source.queries.length === 1
  && source.queries[0] === source.topic));
assert.equal(initialA.reduce((sum, source) => sum + source.weight, 0), 100);
const initialCount = planInitialSources({ topics: initialTopics, seed: 21, count: 2 });
assert.deepEqual(initialCount.map(source => source.topic), initialA.slice(0, 2).map(source => source.topic));
assert.equal(initialCount.reduce((sum, source) => sum + source.weight, 0), 100);
const initialTwo = planInitialSources({ topics: ['cats', 'space'], seed: 4 });
assert.equal(initialTwo.length, 2);
assert.equal(initialTwo.reduce((sum, source) => sum + source.weight, 0), 100);
assert.deepEqual(planInitialSources({ topics: [], seed: 4 }), []);
assert.deepEqual(planInitialSources({ topics: ['cats'], seed: 4, count: 0 }), []);
assert.equal(RECOMMEND_INITIAL_LIMIT, 9);

// Selection honours quotas, the per-author cap, media dedupe and one tag per
// item. A short pool is refilled from the remaining sources.
const many = (prefix, count, handle = '') => Array.from({ length: count }, (_, index) => vid(
  `${prefix}${index}`.padStart(6, '0'),
  `${prefix}${index}`,
  handle || `${prefix}_author${index}`,
));
const selected = selectRecommendations([
  { kind: 'interest', topic: 'cats', weight: 40, items: many('1', 5, 'same_author') },
  { kind: 'related', weight: 30, items: many('2', 5) },
  { kind: 'explore', topic: 'space', weight: 30, items: many('3', 5) },
], { limit: RECOMMEND_MANUAL_LIMIT, seed: 11 });
assert.equal(selected.items.length, RECOMMEND_MANUAL_LIMIT);
assert(selected.items.length <= RECOMMEND_MANUAL_LIMIT);
assert.equal(new Set(selected.items.map(item => item.id)).size, selected.items.length);
assert.equal(selected.items.filter(item => item.handle === 'same_author').length, RECOMMEND_MAX_PER_HANDLE);
const wideCap = selectRecommendations([
  { kind: 'interest', weight: 100, items: many('7', 8, 'one_author') },
], { limit: 6, seed: 1, maxPerHandle: 5 });
assert.equal(wideCap.items.length, 5);
const narrowCap = selectRecommendations([
  { kind: 'interest', weight: 100, items: many('8', 8, 'one_author') },
], { limit: 6, seed: 1, maxPerHandle: 1 });
assert.equal(narrowCap.items.length, 1);
assert(selected.items.every(item => ['interest', 'related', 'explore'].includes(item.recommendSource.kind)));
assert.equal(selected.items.filter(item => item.recommendSource.kind === 'interest').length <= 3, true);
assert.equal(Object.values(selected.counts).reduce((sum, count) => sum + count, 0), selected.items.length);

const refilled = selectRecommendations([
  { kind: 'interest', topic: 'cats', weight: 40, items: [vid('100001')] },
  { kind: 'related', weight: 30, items: many('2', 5) },
  { kind: 'explore', topic: 'space', weight: 30, items: many('3', 5) },
], { limit: RECOMMEND_MANUAL_LIMIT, seed: 5 });
assert.equal(refilled.items.length, RECOMMEND_MANUAL_LIMIT);
assert.equal(refilled.items.filter(item => item.recommendSource.kind === 'interest').length, 1);

// Same media under two tweet ids is one video.
const mediaDupes = selectRecommendations([
  { kind: 'interest', topic: 'cats', weight: 50, items: [vid('200001', 'shared-media', 'a')] },
  { kind: 'related', weight: 50, items: [vid('200002', 'shared-media', 'b'), vid('200003', 'other', 'b')] },
], { limit: 6, seed: 2 });
assert.deepEqual(mediaDupes.items.map(item => item.id).sort(), ['200001', '200003']);
assert.equal(recommendationKeys(vid('200001', 'shared-media'))[1], 'm:media:shared-media');

// One exhausted pool must not leave the queue short. Distinct interest
// topics share a kind but have independent diversity caps.
const tinyExplore = { kind: 'explore', topic: 'space', weight: 20, items: many('5', 1) };
const fullInterest = { kind: 'interest', topic: 'cats', weight: 80, items: many('6', 8) };
assert.equal(selectRecommendations([fullInterest, tinyExplore], { limit: 6 }).items.length, 6);
const twoTopics = selectRecommendations([fullInterest, { ...fullInterest, topic: 'jazz', items: many('7', 8) },
  tinyExplore], { limit: 6 });
assert.equal(twoTopics.items.length, 6);
assert(twoTopics.items.filter(item => item.recommendSource.topic === 'cats').length <= 3);
const commonHandle = [
  { id: 'yt:abcdefghijk', platform: 'youtube', handle: 'host', channelId: 'channel-A' },
  { id: 'yt:abcdefghijl', platform: 'youtube', handle: 'host', channelId: 'channel-B' },
  vid('555555', 'different', 'host'),
];
assert.equal(selectRecommendations([{ kind: 'interest', items: commonHandle }], { limit: 3, maxPerHandle: 1 }).items.length, 3);
const oneSource = { kind: 'interest', items: [...many('1', 2, 'first'), ...many('2', 2, 'second')] };
for (let seed = 0; seed < 16; seed++) {
  const picks = selectRecommendations([oneSource], { limit: 4, seed }).items;
  assert(picks.every((item, i) => !i || picks[i - 1].handle !== item.handle));
}

const candidates = ['a', 'b', 'c'].map((handle, index) => vid(700000 + index, index, handle));
const recentFavorite = [vid(800000, 0, 'B')];
assert.deepEqual(prioritizeFavoriteAuthor(candidates, recentFavorite).map(item => item.handle), ['b', 'a', 'c']);
assert.deepEqual(candidates.map(item => item.handle), ['a', 'b', 'c']);
assert.deepEqual(prioritizeFavoriteAuthor(candidates, []), candidates);
const exploreFirst = [{ ...candidates[0], recommendSource: {kind: 'explore'} }, ...candidates.slice(1)];
assert.deepEqual(prioritizeFavoriteAuthor(exploreFirst, recentFavorite), exploreFirst);
const repeated = [candidates[1], candidates[0], candidates[1]];
assert.deepEqual(prioritizeFavoriteAuthor(repeated, recentFavorite), repeated);

const auto = selectRecommendations([
  { kind: 'interest', topic: 'cats', weight: 100, items: many('4', 8) },
], { limit: RECOMMEND_AUTO_LIMIT, seed: 4 });
assert.equal(RECOMMEND_AUTO_LIMIT, 6);
assert.equal(auto.items.length, RECOMMEND_AUTO_LIMIT);
assert(selectRecommendations([], { limit: 6 }).items.length === 0);
assert(selectRecommendations([{ kind: 'bogus', items: many('5', 3) }], { limit: 3 }).items.length === 0);

assert.equal(recommendationSeed('a', 'b'), recommendationSeed('a', 'b'));
assert.notEqual(recommendationSeed('a', 'b'), recommendationSeed('a', 'c'));

// Cooldown memory is TTL-bounded, newest-first on truncation, and merges
// duplicate keys instead of growing forever.
const exposure = addCooldown([], ['100001', '100002'], now, RECOMMEND_EXPOSURE_TTL_MS, 100);
assert.deepEqual(cooldownKeys(exposure), ['100001', '100002']);
assert.deepEqual(cooldownKeys(pruneCooldown(exposure, now + RECOMMEND_EXPOSURE_TTL_MS - 1,
  RECOMMEND_EXPOSURE_TTL_MS, 100)), ['100001', '100002']);
assert.deepEqual(pruneCooldown(exposure, now + RECOMMEND_EXPOSURE_TTL_MS,
  RECOMMEND_EXPOSURE_TTL_MS, 100), []);
const grown = addCooldown(exposure, ['100001'], now + 5, RECOMMEND_EXPOSURE_TTL_MS, 2);
assert.deepEqual(cooldownKeys(grown), ['100002', '100001']);

// Request/result reducer: one deterministic winner, expiry guards, and a
// result must match both ids before it can replace the batch.
let state = createRecommendationState();
const baseRequest = {
  type: MSG.RECOMMEND_REQUEST,
  requestId: 'rc_alpha',
  batchId: 'rb_alpha',
  origin: 'manual',
  requester: 'client-a',
  mode: 'mixed',
  version: version(2),
  createdAt: now,
  expiresAt: now + RECOMMEND_REQUEST_TTL_MS,
  batchExpiresAt: now + RECOMMEND_BATCH_TTL_MS,
};
state = acceptRecommendationRequest(state, { ...baseRequest, origin: 'auto' }, { now });
assert.equal(state.status, 'idle');
state = acceptRecommendationRequest(state, { ...baseRequest, expiresAt: now - 1 }, { now });
assert.equal(state.status, 'idle');
state = acceptRecommendationRequest(state, baseRequest, { now });
assert.equal(state.status, 'loading');
assert.equal(state.requestId, 'rc_alpha');
assert.equal(acceptRecommendationRequest(state, baseRequest, { now }), state);

// Higher Lamport counter or a smaller request id on a tie wins.
const higher = { ...baseRequest, requestId: 'rc_beta', batchId: 'rb_beta', version: version(3) };
const higherState = acceptRecommendationRequest(state, higher, { now });
assert.equal(higherState.requestId, 'rc_beta');
assert.equal(acceptRecommendationRequest(higherState, {
  ...baseRequest, requestId: 'rc_aaa', batchId: 'rb_aaa', version: version(3),
}, { now }).requestId, 'rc_aaa');
assert.equal(acceptRecommendationRequest(higherState, {
  ...baseRequest, requestId: 'rc_zzz', batchId: 'rb_zzz', version: version(2),
}, { now }).requestId, 'rc_beta');

const resultItems = [vid('300001', 'm1', 'one'), vid('300002', 'm2', 'two')];
const result = {
  type: MSG.RECOMMEND_ITEMS,
  requestId: 'rc_alpha',
  batchId: 'rb_alpha',
  version: version(2),
  failures: [{ kind: 'explore', message: 'rate limited' }],
  rawCount: 9,
  batchExpiresAt: now + RECOMMEND_BATCH_TTL_MS,
};
assert.equal(acceptRecommendationResult(state, { ...result, requestId: 'rc_other' }, resultItems, { now }).status, 'loading');
assert.equal(acceptRecommendationResult(state, { ...result, batchExpiresAt: now - 1 }, resultItems, { now }).status, 'loading');
assert.equal(acceptRecommendationResult(state, { ...result, version: version(1) }, resultItems, { now }).status, 'loading');
let ready = acceptRecommendationResult(state, result, resultItems, { now });
assert.equal(ready.status, 'ready');
assert.equal(ready.items.length, 2);
assert.equal(ready.failures.length, 1);
assert.equal(ready.rawCount, 9);
assert.equal(ready.expiresAt, 0);

let removed = acceptRecommendationAction(ready, { batchId: 'rb_alpha', itemId: '300001' });
assert.deepEqual(removed.items.map(item => item.id), ['300002']);
assert.equal(acceptRecommendationAction(removed, { batchId: 'rb_other', itemId: '300002' }), removed);
removed = acceptRecommendationAction(removed, { batchId: 'rb_alpha', itemId: '300002' });
assert.equal(removed.status, 'empty');
assert.equal(acceptRecommendationAction(removed, { batchId: 'rb_alpha', itemId: '300002' }), removed);

const failed = failRecommendation(ready, 'rc_alpha', 'extension timeout', { now });
assert.equal(failed.status, 'error');
assert.equal(failed.items.length, 0);
assert.equal(failed.batchExpiresAt <= now, true);
assert.equal(failRecommendation(ready, 'rc_other', 'stale'), ready);

// Auto refill is a room-shared, versioned preference. Older settings never
// overwrite a newer click.
let settings = acceptRecommendationSettings(createRecommendationState(), {
  version: version(5), autoRefill: false,
});
assert.equal(settings.autoRefill, false);
assert.equal(acceptRecommendationSettings(settings, { version: version(4), autoRefill: true }), settings);
settings = acceptRecommendationSettings(settings, { version: version(6), autoRefill: true });
assert.equal(settings.autoRefill, true);
assert.equal(acceptRecommendationSettings(settings, { version: null, autoRefill: false }), settings);

// Session memory is recommendations-only and scoped per account and room.
const store = new Map();
const storage = {
  getItem: key => (store.has(key) ? store.get(key) : null),
  setItem: (key, value) => store.set(key, value),
};
let memory = loadRecommendationMemory('user-1', 'ABC123', storage);
memory = recordRecommendationExposure(memory, [vid('400001'), vid('400002')], now);
memory = recordRecommendationRejection(memory, vid('400003'), now);
assert.deepEqual(recommendationCooldownKeys(memory).sort(), [
  '400001', '400002', '400003',
  'm:media:400001', 'm:media:400002', 'm:media:400003',
]);
assert(recommendationCooldownBloom(memory).length > 0);
assert.equal(saveRecommendationMemory('user-1', 'ABC123', memory, storage), true);
assert.equal(store.size, 1);
assert.deepEqual(recommendationCooldownKeys(memory, now + RECOMMEND_EXPOSURE_TTL_MS).sort(),
  recommendationKeys(vid('400003')).sort());
assert.deepEqual(recommendationCooldownKeys(memory, now + RECOMMEND_REJECT_TTL_MS), []);
const loaded = loadRecommendationMemory('user-1', 'ABC123', storage);
assert.deepEqual(recommendationCooldownKeys(loaded).sort(), recommendationCooldownKeys(memory).sort());
assert.equal(loadRecommendationMemory('user-2', 'ABC123', storage).exposure.length, 0);
assert.equal(loadRecommendationMemory('user-1', 'XYZ999', storage).exposure.length, 0);
const rejectedOnly = pruneCooldown(memory.rejected, now + RECOMMEND_REJECT_TTL_MS - 1,
  RECOMMEND_REJECT_TTL_MS, 100);
assert.deepEqual(cooldownKeys(rejectedOnly), ['400003', 'm:media:400003']);

// Accepting a candidate is a queue intent; requests/results/settings are not.
assert.deepEqual(eventFields({ type: MSG.RECOMMEND_ACTION, action: 'accept', placement: 'next' }, 'x'),
  ['queue', 'selection', 'playback']);
assert.deepEqual(eventFields({ type: MSG.RECOMMEND_ACTION, action: 'accept', placement: 'tail' }, 'x'), ['queue']);
assert.deepEqual(eventFields({ type: MSG.RECOMMEND_ACTION, action: 'accept', placement: 'tail' }, ''),
  ['queue', 'selection', 'playback']);
assert.deepEqual(eventFields({ type: MSG.RECOMMEND_ACTION, action: 'accept-all' }, 'x'), ['queue']);
assert.deepEqual(eventFields({ type: MSG.RECOMMEND_ACTION, action: 'accept-all' }, ''),
  ['queue', 'selection', 'playback']);
assert.deepEqual(eventFields({ type: MSG.RECOMMEND_ACTION, action: 'reject' }, 'x'), []);
assert.deepEqual(eventFields({ type: MSG.RECOMMEND_REQUEST }, 'x'), []);
assert.deepEqual(eventFields({ type: MSG.RECOMMEND_ITEMS }, 'x'), []);
assert.deepEqual(eventFields({ type: MSG.RECOMMEND_SETTINGS }, 'x'), []);

assert.equal(recommendationSourceLabel({ kind: 'interest', topic: 'cats' }), '兴趣 · cats');
assert.equal(recommendationSourceLabel({ kind: 'related' }), '相似视频');
assert.equal(recommendationSourceLabel({ kind: 'account' }, 'douyin'), '抖音账号首页');
assert.equal(recommendationSourceLabel({ kind: 'account' }, 'bilibili'), 'B 站账号首页');
assert.equal(recommendationSourceLabel({ kind: 'explore', topic: 'space' }), '探索 · space');
assert.equal(recommendationSourceLabel(null), '推荐');

console.log('[ok] recommendation planning, quotas, caps, cooldowns, batch reducer and queue intent checks passed');
