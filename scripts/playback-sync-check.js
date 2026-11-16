import assert from 'node:assert/strict';
import { clockIsFresh, playbackCorrection } from '../apps/web/src/playback-sync.js';
const playback = { positionMs: 10_000, anchorServerMs: 1000, rate: 1, paused: false };
const input = { playback, now: 1000, currentTime: 10, ready: true, clockFresh: true, sampled: true };
assert(clockIsFresh(1000, 2000));
assert(!clockIsFresh(1000, 46000));
assert(!clockIsFresh(3000, 2000));
assert.equal(playbackCorrection(input).action, 'none');
assert.equal(playbackCorrection({ ...input, currentTime: 9.4 }).action, 'none');
const first = playbackCorrection({ ...input, currentTime: 8 });
assert.equal(first.action, 'none');
const second = playbackCorrection({ ...input, currentTime: 8 }, first.state);
assert.equal(second.action, 'rate');
assert.equal(second.rate, 1.06);
assert.equal(playbackCorrection({ ...input, currentTime: 9.8 }, second.state).rate, 1);
const seek = playbackCorrection({ ...input, currentTime: 1 });
assert.equal(seek.action, 'seek');
assert.equal(playbackCorrection({ ...input, currentTime: 1, now: 2000 }, seek.state).action, 'none');
assert.equal(playbackCorrection({ ...input, currentTime: 1, force: true }, seek.state).action, 'seek');
for (const gate of [{ blocked: true }, { ready: false }, { clockFresh: false }]) {
  assert.equal(playbackCorrection({ ...input, currentTime: 1, force: true, ...gate }).action, 'none');
}
assert.equal(playbackCorrection({ ...input, playback: { ...playback, paused: true }, currentTime: 8 }).action, 'seek');
assert.equal(playbackCorrection({ ...input, duration: 3 }).target, 2.95);
assert.equal(playbackCorrection({ ...input, duration: 0.01 }).target, 0);
assert.equal(playbackCorrection({ ...input, playback: { ...playback, rate: 1.5 }, currentTime: 8 }, first.state).rate, 1.59);
assert.equal(playbackCorrection({ ...input, playback: { ...playback, paused: true }, currentTime: 8 }, seek.state).action, 'seek', 'new paused targets must not wait for the playing correction cooldown');
console.log('playback correction and clock freshness checks passed');
