import assert from 'node:assert/strict';
import { roomPositionMs } from '../apps/web/src/playback-clock.js';

const state = { positionMs: 12_000, anchorServerMs: 1000, rate: 1, paused: false };
assert.equal(roomPositionMs(state, 6000), 17_000);
assert.equal(roomPositionMs(state, 500), 12_000);
assert.equal(roomPositionMs({ ...state, paused: true }, 6000), 12_000);
assert.equal(roomPositionMs({ ...state, rate: 1.5 }, 6000), 19_500);
assert.equal(roomPositionMs(null, 6000), 0);
// Pausing from a resolver-only computer must preserve the room position.
const paused = { ...state, positionMs: roomPositionMs(state, 6000), anchorServerMs: 6000, paused: true };
assert.equal(roomPositionMs(paused, 9000), 17_000);
assert.equal(roomPositionMs({ ...paused, paused: false, anchorServerMs: 9000 }, 11_000), 19_000);
console.log('[ok] resolver-only room clock preserves progress across pause/resume without a media element');
