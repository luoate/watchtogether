import assert from 'node:assert/strict';
import { MSG } from '@wt/shared';
import { eventFields, createIntentClock, createRoomState, acceptIntent, generationOf, recoveryWins, validRecovery, freshStatus, eligiblePeers, readinessDecision, bufferedAhead, mediaReady, serialIngress } from '../apps/web/src/room-sync.js';
import { playbackCorrection } from '../apps/web/src/playback-sync.js';
const clock = createIntentClock('a');
clock.observe({ counter: 8, actor: 'b' });
const v = clock.next();
assert.equal(v.counter, 9);
const state = createRoomState();
assert(acceptIntent(state, { type: MSG.QUEUE_NEXT, version: v, generation: generationOf(v) }, { local: true }));
assert(!acceptIntent(state, { type: MSG.PLAYBACK, version: { counter: 10, actor: 'b' }, generation: 'old' }));
assert(acceptIntent(state, { type: MSG.PLAYBACK })); // old clients still work
const candidate = { items: [{ id: 'one' }], index: 0, generation: '10:b',
  versions: Object.fromEntries(['queue', 'selection', 'playback'].map(k => [k, { counter: 10, actor: 'b' }])),
  playback: { itemId: 'one', generation: '10:b', positionMs: 0, anchorServerMs: 100, paused: true, rate: 1 } };
assert(validRecovery(candidate, 100));
assert(recoveryWins(state, candidate, state.revision, 100));
assert(!recoveryWins(state, candidate, state.revision - 1, 100)); // local intent beats late response
assert(!validRecovery({ ...candidate, playback: { ...candidate.playback, generation: 'old' } }, 100));
assert(!validRecovery({ ...candidate, items: Array(101).fill({ id: 'one' }) }, 100));
const record = { sessionId: 's', serverTime: 100, expiresAt: 10100,
  status: { protocol: 2, enabled: true, visible: true, restored: true, generation: 'g', ready: true } };
assert(freshStatus(record, 1000));
assert(!freshStatus(record, 10100)); // repeated poll never renews TTL
assert(!freshStatus(record, 1000, { sessionId: 'other' }));
const records = new Map([['a', record], ['b', { ...record, sessionId: 't' }]]);
const participants = [{ clientId: 'a', sessionId: 's' }, { clientId: 'b', sessionId: 't' }];
const eligible = eligiblePeers(participants, records, 1000);
assert.deepEqual(eligible, ['a/s', 'b/t']);
assert.equal(eligiblePeers([...participants, { clientId: 'legacy' }], records, 1000), null);
const wait = { eligible, generation: 'g', coordinator: 'a/s', deadline: 3500 };
assert(readinessDecision(wait, records, participants, 1000, 'a/s'));
records.get('b').status = { ...record.status, ready: false };
assert(!readinessDecision(wait, records, participants, 1000, 'a/s'));
assert(readinessDecision(wait, records, participants, 3500, 'a/s'));
assert(readinessDecision(wait, records, participants.slice(1), 3500, 'b/t')); // takeover, no second queue advance
assert(!readinessDecision(null, records, participants, 3500, 'a/s')); // manual cancellation
assert.equal(playbackCorrection({ playback: { paused: false, positionMs: 0, anchorServerMs: 2000 }, now: 1000 }).action, 'wait');
const video = { currentSrc: 'new', currentTime: 0, readyState: 4, buffered: { length: 1, start: () => 0, end: () => 5 } };
assert(mediaReady(video, 'new', false));
const splitBuffer = { buffered: { length: 2, start: i => [0, 8][i], end: i => [2, 12][i] } };
assert.equal(bufferedAhead(splitBuffer, 0), 2);
assert.equal(bufferedAhead(splitBuffer, 5), 0);
assert.equal(bufferedAhead(splitBuffer, 9), 3);
assert(!mediaReady({ ...video, isYouTubeShim: true, readyState: 0 }, 'new', false));
assert(!mediaReady(video, 'old', false));
assert(!mediaReady(video, 'new', true));
const ingress = serialIngress(); const order = [];
await Promise.all([ingress(async () => { await Promise.resolve(); order.push('snapshot'); }), ingress(async () => order.push('live'))]);
assert.deepEqual(order, ['snapshot', 'live']);
await ingress(() => Promise.reject(new Error('decrypt'))).catch(() => {});
await ingress(() => order.push('after-error'));
assert.equal(order.at(-1), 'after-error');
console.log('room sync versions, recovery, TTL, readiness and ingress checks passed');

assert.deepEqual(eventFields({ type: MSG.QUEUE_ADD, items: [{ id: 'two' }] }, 'one'), ['queue']);
assert.deepEqual(eventFields({ type: MSG.QUEUE_EDIT, action: 'move-up', itemId: 'two' }, 'one'), ['queue']);
assert.deepEqual(eventFields({ type: MSG.QUEUE_EDIT, action: 'remove', itemId: 'one' }, 'one'), ['queue', 'selection', 'playback']);
// A jump is a selection even when it carries no moveToFront flag: the target
// id alone defines the new item, so the queue is not reordered.
assert.deepEqual(eventFields({ type: MSG.QUEUE_JUMP, fromItemId: 'one', toItemId: 'two' }, 'one'), ['queue', 'selection', 'playback']);
const before = { ...state.versions }; const generation = state.generation;
assert(acceptIntent(state, { type: MSG.QUEUE_ADD, version: { counter: 20, actor: 'a' }, generation: 'unused' }, { currentItemId: 'one' }));
assert.equal(state.generation, generation);
assert.equal(state.versions.playback, before.playback);
records.get('a').status = { ...record.status, visible: false };
assert(readinessDecision(wait, records, participants, 3500, 'b/t'));
assert(!mediaReady({ ...video, currentTime: 3 }, 'new', false, 0));
