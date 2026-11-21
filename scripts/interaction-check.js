import assert from 'node:assert/strict';
import { sendRoomEvent, queueAdmission, confirmationStillValid } from '../apps/web/src/interaction.js';
import { followCursor } from '../apps/web/src/room/handlers.js';
import { shouldSkipPrefetch, mainVideoReady, prefetchTargetReached } from '../apps/web/src/room/usePrefetch.js';
const items = [{ id: 'a' }, { id: 'b' }];
assert.equal(queueAdmission(items, 'a', 2), 'duplicate');
assert.equal(queueAdmission(items, 'c', 2), 'full');
assert.equal(queueAdmission(items, 'c', 3), 'ready');
const action = { currentId: 'a', ids: ['a', 'b'] };
assert(confirmationStillValid(action, items, 'a'));
assert(!confirmationStillValid(action, items, 'b'));
assert(!confirmationStillValid(action, [...items].reverse(), 'a'));
assert(!confirmationStillValid(action, [...items, { id: 'c' }], 'a'));
let emits = 0;
const socket = { connected: true, emit() { emits++; } };
const options = { event: {}, cipher: {}, socket, isCurrent: () => true, seal: async () => ({ ct: 'test' }) };
assert((await sendRoomEvent(options)).ok);
assert.equal(emits, 1);
assert(!(await sendRoomEvent({ ...options, validate: () => false })).ok);
assert.equal(emits, 1);
assert(!(await sendRoomEvent({ ...options, cipher: null })).ok);
assert(!(await sendRoomEvent({ ...options, isCurrent: () => false })).ok);
assert(!(await sendRoomEvent({ ...options, socket: { connected: false } })).ok);
assert(!(await sendRoomEvent({ ...options, seal: async () => { throw Error('encryption'); } })).ok);
assert(!(await sendRoomEvent({ ...options, socket: { connected: true, emit: async () => { throw Error('HTTP failed'); } } })).ok);
assert(!(await sendRoomEvent({ ...options, seal: async () => { socket.connected = false; return {}; } })).ok);
assert.equal(emits, 1);
socket.connected = true;
assert((await sendRoomEvent(options)).ok);

// Cursor walking over a cursor list: the sender names both ends of the step,
// so a client that missed an event can catch up and its own echo is ignored.
const queue = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
assert.equal(followCursor(queue, 0, { fromItemId: 'a', toItemId: 'b' }, 1), 1);
assert.equal(followCursor(queue, 2, { fromItemId: 'b', toItemId: 'a' }, -1), 0);
// Catch-up: the client is behind, the event names a target further along.
assert.equal(followCursor(queue, 0, { fromItemId: 'b', toItemId: 'c' }, 1), 2);
assert.equal(followCursor(queue, 2, { fromItemId: 'b', toItemId: 'a' }, -1), 0);
// Own echo: the client already moved past fromItemId, so it drops the event.
assert.equal(followCursor(queue, 1, { fromItemId: 'a', toItemId: 'b' }, 1), -1);
assert.equal(followCursor(queue, 1, { fromItemId: 'c', toItemId: 'b' }, -1), -1);
// Edges, unknown ids and a target that does not sit next to fromItemId.
assert.equal(followCursor(queue, 0, { fromItemId: 'a', toItemId: 'b' }, -1), -1);
assert.equal(followCursor(queue, 2, { fromItemId: 'c', toItemId: 'b' }, 1), -1);
assert.equal(followCursor(queue, 1, { fromItemId: 'gone', toItemId: 'c' }, 1), -1);
assert.equal(followCursor(queue, 1, { fromItemId: 'a', toItemId: 'c' }, 1), -1);
assert.equal(followCursor([], -1, { fromItemId: 'a', toItemId: 'b' }, 1), -1);

function ranges(pairs) {
  return {
    length: pairs.length,
    start: (i) => pairs[i][0],
    end: (i) => pairs[i][1],
  };
}

assert.equal(shouldSkipPrefetch(null), false);
assert.equal(shouldSkipPrefetch({ saveData: true, effectiveType: '4g' }), true);
assert.equal(shouldSkipPrefetch({ saveData: false, effectiveType: '3g' }), true);
assert.equal(shouldSkipPrefetch({ saveData: false, effectiveType: 'slow-2g' }), true);
assert.equal(shouldSkipPrefetch({ saveData: false, effectiveType: '4g' }), false);

const solo = { headSeconds: 2, minStart: 1.5 };
const shared = { headSeconds: 8, minStart: 4 };
// Paused main video still allows prefetch once buffered enough.
assert.equal(mainVideoReady({ paused: true, ended: false, seeking: false, readyState: 4, currentTime: 0, duration: 20, buffered: ranges([[0, 3]]) }, solo), true);
assert.equal(mainVideoReady({ paused: true, ended: false, seeking: false, readyState: 2, currentTime: 0, duration: 20, buffered: ranges([[0, 3]]) }, solo), false);
// Short video fully buffered never starves prefetch, even in shared rooms.
assert.equal(mainVideoReady({ paused: false, ended: false, seeking: false, readyState: 4, currentTime: 1, duration: 6, buffered: ranges([[0, 6]]) }, shared), true);
// Tail of a fully buffered video does not downgrade prefetch right before the end.
assert.equal(mainVideoReady({ paused: false, ended: false, seeking: false, readyState: 4, currentTime: 13.5, duration: 14, buffered: ranges([[0, 14]]) }, solo), true);
// Actively playing video that has not met minStart or headSeconds still backs off.
assert.equal(mainVideoReady({ paused: false, ended: false, seeking: false, readyState: 3, currentTime: 0.5, duration: 30, buffered: ranges([[0, 5]]) }, solo), false);
assert.equal(mainVideoReady({ paused: false, ended: false, seeking: false, readyState: 3, currentTime: 2, duration: 30, buffered: ranges([[0, 3]]) }, solo), false);
assert.equal(mainVideoReady({ paused: false, ended: false, seeking: false, readyState: 3, currentTime: 2, duration: 30, buffered: ranges([[0, 5]]) }, solo), true);

// Prefetch target stops early for short videos once fully buffered.
assert.equal(prefetchTargetReached({ duration: 6, buffered: ranges([[0, 5.6]]) }, 10), true);
assert.equal(prefetchTargetReached({ duration: 6, buffered: ranges([[0, 4]]) }, 10), false);
assert.equal(prefetchTargetReached({ duration: 30, buffered: ranges([[0, 10]]) }, 10), true);
assert.equal(prefetchTargetReached({ duration: 30, buffered: ranges([[0, 9.5]]) }, 10), false);

console.log('[ok] admission, stale confirmations, disconnected/failed sends, connection changes and recovery, cursor walking, prefetch');
