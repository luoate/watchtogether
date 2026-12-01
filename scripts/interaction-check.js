import assert from 'node:assert/strict';
import { sendRoomEvent, queueAdmission, confirmationStillValid } from '../apps/web/src/interaction.js';
import { followCursor, dispatchRoomEvent } from '../apps/web/src/room/handlers.js';
import { MSG } from '@wt/shared';
import { parseRoomEntry } from '../apps/web/src/utils/room-url.js';
import { nextVariantIndex } from '../apps/web/src/room/usePlayerControls.js';
import { shouldSkipPrefetch, mainVideoReady, prefetchTargetReached } from '../apps/web/src/room/usePrefetch.js';
const items = [{ id: 'a' }, { id: 'b' }];
let chat = [];
const chatContext = { MSG, dedupeKey: 'chat', setChat: update => { chat = update(chat); } };
const chatEnvelope = { senderId: 'peer', serverTime: 2000 };
for (const marker of [undefined, { itemId: 'wrong', positionMs: 0 }, { itemId: '123456', positionMs: -1 }]) {
  dispatchRoomEvent(chatEnvelope, { type: MSG.CHAT, text: 'hello', marker }, chatContext);
  assert.equal(chat.at(-1).text, 'hello');
  assert.equal(chat.at(-1).marker, null);
}
for (const itemId of ['123456', 'yt:abcdefghijk']) {
  const marker = { itemId, positionMs: 0 };
  dispatchRoomEvent(chatEnvelope, { type: MSG.CHAT, text: '[0:00]', marker }, chatContext);
  assert.deepEqual(chat.at(-1).marker, marker);
}
assert.deepEqual(parseRoomEntry(' abc123 '), { id: 'ABC123', path: '/r/ABC123', key: '' });
assert.deepEqual(parseRoomEntry('https://example.com/s/aBc123#k=Aa_Bb'), { id: 'ABC123', path: '/s/ABC123', key: 'Aa_Bb' });
assert.equal(parseRoomEntry('https://example.com/r/abc123?view=classic').path, '/r/ABC123?view=classic');
assert.equal(parseRoomEntry('https://example.com/wrong/ABC123'), null);
for (const count of [1, 2, 3, 6]) {
  for (const preferred of [0, count - 1]) {
    const tried = new Set();
    for (let index = preferred; index >= 0; index = nextVariantIndex(index, count, preferred)) {
      assert(!tried.has(index));
      tried.add(index);
    }
    assert.equal(tried.size, count);
  }
}

// Previewing a search never mutates either viewer's queue.
const browseReply = { type: MSG.SEARCH_ITEMS, requestId: 'browse-owner', items: [
  { id: '123456', handle: 'film', variants: [{ url: 'https://video.twimg.com/sample.mp4' }] },
] };
let preview;
const browseContext = {
  MSG, searchRequestIdRef: { current: 'browse-other' },
  clearSearchPending() {}, setRequestFeedback() {}, setSearchResults(results) { preview = results; },
};
dispatchRoomEvent(chatEnvelope, browseReply, browseContext);
assert.equal(preview, undefined);
browseContext.searchRequestIdRef.current = browseReply.requestId;
dispatchRoomEvent(chatEnvelope, browseReply, browseContext);
assert.equal(preview[0].id, '123456');

const ctx = {
  MSG, clientIdRef: { current: 'me' }, currentItemRef: { current: items[0] },
  replayingRef: { current: true }, playbackRef: { current: null },
  localAnchorRef: { current: { at: Date.now(), anchorServerMs: 8000 } },
  videoRef: { current: { currentTime: 12 } }, setPlayback() {}, serverNow: () => 8000,
  applyPlayback() { throw Error('should not play during replay'); },
};
const playback = { type: MSG.PLAYBACK, itemId: 'a', generation: 'g', anchorServerMs: 1000,
  version: { counter: 2, actor: 'me' }, paused: true, positionMs: 3300, seek: true };
dispatchRoomEvent({ senderId: 'me', serverTime: 1000 }, playback, ctx);
assert.equal(ctx.playbackRef.current.positionMs, 3300);
ctx.replayingRef.current = false;
let forced = false;
ctx.applyPlayback = (_, options) => { forced = options.force; };
dispatchRoomEvent({ senderId: 'peer', serverTime: 1200 }, { ...playback, positionMs: 1600 }, ctx);
assert(forced);
assert.equal(ctx.playbackRef.current.positionMs, 1600);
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

const thresholds = { headSeconds: 4, minStart: 3 };
// Paused main video still allows prefetch once buffered enough.
assert.equal(mainVideoReady({ paused: true, ended: false, seeking: false, readyState: 4, currentTime: 0, duration: 20, buffered: ranges([[0, 4.5]]) }, thresholds), true);
assert.equal(mainVideoReady({ paused: true, ended: false, seeking: false, readyState: 2, currentTime: 0, duration: 20, buffered: ranges([[0, 4.5]]) }, thresholds), false);
// Short video fully buffered never starves prefetch.
assert.equal(mainVideoReady({ paused: false, ended: false, seeking: false, readyState: 4, currentTime: 1, duration: 6, buffered: ranges([[0, 6]]) }, thresholds), true);
// Tail of a fully buffered video does not downgrade prefetch right before the end.
assert.equal(mainVideoReady({ paused: false, ended: false, seeking: false, readyState: 4, currentTime: 13.5, duration: 14, buffered: ranges([[0, 14]]) }, thresholds), true);
// Actively playing video that has not met minStart (3s) or headSeconds (4s) still backs off.
assert.equal(mainVideoReady({ paused: false, ended: false, seeking: false, readyState: 3, currentTime: 2.5, duration: 30, buffered: ranges([[0, 10]]) }, thresholds), false);
assert.equal(mainVideoReady({ paused: false, ended: false, seeking: false, readyState: 3, currentTime: 3, duration: 30, buffered: ranges([[0, 6.5]]) }, thresholds), false);
assert.equal(mainVideoReady({ paused: false, ended: false, seeking: false, readyState: 3, currentTime: 3, duration: 30, buffered: ranges([[0, 7]]) }, thresholds), true);

// Prefetch target stops early for short videos once fully buffered.
assert.equal(prefetchTargetReached({ duration: 6, buffered: ranges([[0, 5.6]]) }, 10), true);
assert.equal(prefetchTargetReached({ duration: 6, buffered: ranges([[0, 4]]) }, 10), false);
assert.equal(prefetchTargetReached({ duration: 30, buffered: ranges([[0, 10]]) }, 10), true);
assert.equal(prefetchTargetReached({ duration: 30, buffered: ranges([[0, 9.5]]) }, 10), false);
assert.equal(prefetchTargetReached({ duration: 30, buffered: ranges([[0, 1], [8, 30]]) }, 10), false);
assert.equal(prefetchTargetReached({ duration: 6, buffered: ranges([[3, 6]]) }, 10), false);
assert.equal(mainVideoReady({ currentTime: 4, duration: 20, readyState: 4, buffered: ranges([[0, 5], [18, 20]]) }, thresholds), false);

console.log('[ok] admission, stale confirmations, disconnected/failed sends, connection changes and recovery, cursor walking, prefetch');
