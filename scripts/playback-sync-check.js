import assert from 'node:assert/strict';
import {
  EMERGENCY_SEEK_MS,
  END_GUARD_MS,
  NOOP_DRIFT_MS,
  PAUSE_ALIGN_MS,
  PAUSED_SEEK_MS,
  SEEK_BACKWARD_MS,
  SEEK_COOLDOWN_MS,
  SEEK_FORWARD_MS,
  START_GRACE_MS,
  clockIsFresh,
  playbackCorrection,
} from '../apps/web/src/playback-sync.js';

const playback = { positionMs: 10_000, anchorServerMs: 1000, rate: 1, paused: false };
const input = { playback, now: 1000, currentTime: 10, ready: true, clockFresh: true, sampled: true };

assert.equal(NOOP_DRIFT_MS, 1200);
assert.equal(SEEK_FORWARD_MS, 6000);
assert.equal(SEEK_BACKWARD_MS, 12000);
assert.equal(EMERGENCY_SEEK_MS, 30000);
assert.equal(SEEK_COOLDOWN_MS, 10000);
assert.equal(PAUSED_SEEK_MS, 2000);
assert.equal(PAUSE_ALIGN_MS, 250);
assert.equal(START_GRACE_MS, 1500);
assert.equal(END_GUARD_MS, 1000);

assert(clockIsFresh(1000, 2000));
assert(!clockIsFresh(1000, 46000));
assert(!clockIsFresh(3000, 2000));

// The dead zone is deliberately wide: a second of drift is left alone.
assert.equal(playbackCorrection(input).action, 'none');
assert.equal(playbackCorrection({ ...input, currentTime: 8.9 }).action, 'none');
assert.equal(playbackCorrection({ ...input, currentTime: 11.1 }).action, 'none');

// Small sustained drift converges with a cap of ±6% playback rate, and the
// nudge ends as soon as the drift returns to the dead zone.
const first = playbackCorrection({ ...input, currentTime: 8.2 });
assert.equal(first.action, 'none');
const second = playbackCorrection({ ...input, currentTime: 8.2 }, first.state);
assert.equal(second.action, 'rate');
assert.equal(second.rate, 1.06);
const discrete = { ...input, supportsRateNudge: false, currentTime: 7 };
const discreteFirst = playbackCorrection(discrete);
const discreteSecond = playbackCorrection(discrete, discreteFirst.state);
assert.equal(discreteSecond.action, 'none');
const discreteThird = playbackCorrection(discrete, discreteSecond.state);
assert.equal(discreteThird.action, 'seek');
assert.equal(playbackCorrection(discrete, discreteThird.state).action, 'none');
assert.equal(playbackCorrection({ ...discrete, graceUntil: 5000 }, discreteSecond.state).action, 'none');
assert.equal(playbackCorrection({ ...input, currentTime: 9.9 }, second.state).rate, 1);
assert.equal(playbackCorrection({ ...input, playback: { ...playback, rate: 1.5 }, currentTime: 8 }, first.state).rate, 1.59);

// Backwards drift must be confirmed by two same-direction samples; forwards
// drift may seek at once. A direction change starts a fresh run.
const backward = { ...input, currentTime: 22 };
const backwardFirst = playbackCorrection(backward);
assert.equal(backwardFirst.action, 'none');
assert.equal(playbackCorrection(backward, backwardFirst.state).action, 'seek');
const forward = playbackCorrection({ ...input, currentTime: 3 });
assert.equal(forward.action, 'seek');
assert.equal(playbackCorrection({ ...input, currentTime: 3 }, backwardFirst.state).action, 'seek');
assert.equal(playbackCorrection({ ...input, playback: { ...playback, positionMs: 15000 }, currentTime: 8 }).action, 'seek');
const emergency = playbackCorrection({ ...input, currentTime: 45 });
assert.equal(emergency.action, 'seek');
const cooldown = playbackCorrection({ ...input, currentTime: 45, now: 5000 }, emergency.state);
assert.equal(cooldown.action, 'none');
assert.equal(playbackCorrection({ ...input, currentTime: 45, now: 11_000 }, cooldown.state).action, 'seek');

// A pause is corrected only beyond two seconds, never across the last second,
// and it does not wait for the playing-correction direction samples.
assert.equal(playbackCorrection({ ...input, playback: { ...playback, paused: true }, currentTime: 8.9 }).action, 'none');
assert.equal(playbackCorrection({ ...input, playback: { ...playback, paused: true }, currentTime: 8 }).action, 'seek');
assert.equal(playbackCorrection({ ...input, playback: { ...playback, paused: true }, duration: 20, currentTime: 19.5 }).action, 'none');

// A fresh remote pause freezes everyone on the same frame: it aligns to a
// quarter second instead of the steady-state two, and it also applies while a
// startup grace is running.
const pausedRoom = { ...playback, paused: true };
assert.equal(playbackCorrection({ ...input, playback: pausedRoom, currentTime: 9.6 }).action, 'none');
assert.equal(playbackCorrection({ ...input, playback: pausedRoom, currentTime: 9.6, pauseAlign: true }).action, 'seek');
assert.equal(playbackCorrection({ ...input, playback: pausedRoom, currentTime: 9.8, pauseAlign: true }).action, 'none');
assert.equal(playbackCorrection({ ...input, playback: pausedRoom, currentTime: 9.6, pauseAlign: true, graceUntil: 5000 }).action, 'seek');

// A finished element is never moved automatically; an explicit request still
// works, and the end guard also stops automatic seeks in the last second.
assert.equal(playbackCorrection({ ...input, currentTime: 2, ended: true }).action, 'none');
assert.equal(playbackCorrection({ ...input, currentTime: 2, ended: true, force: true }).action, 'seek');
const nearEnd = { ...input, playback: { positionMs: 0, anchorServerMs: 1000, rate: 1, paused: false }, duration: 20, currentTime: 19.2 };
const nearEndFirst = playbackCorrection(nearEnd);
assert.equal(nearEndFirst.action, 'none');
assert.notEqual(playbackCorrection(nearEnd, nearEndFirst.state).action, 'seek');
const targetNearEnd = { ...input, playback: { ...playback, positionMs: 19_500 }, duration: 20, currentTime: 5 };
assert.notEqual(playbackCorrection(targetNearEnd, playbackCorrection(targetNearEnd).state).action, 'seek');

// Startup grace suppresses hard seeks but still lets a rate nudge converge a
// late viewer; an explicit follow/seek request overrides it.
const grace = { ...input, currentTime: 2, graceUntil: 5000 };
const graceFirst = playbackCorrection(grace);
assert.equal(graceFirst.action, 'none');
const graceSecond = playbackCorrection(grace, graceFirst.state);
assert.equal(graceSecond.action, 'rate');
assert.equal(graceSecond.rate, 1.06);
assert.equal(playbackCorrection({ ...grace, force: true }).action, 'seek');

// A future anchor waits, and duration clamps the target inside the media.
assert.equal(playbackCorrection({ ...input, playback: { ...playback, anchorServerMs: 2000 } }).action, 'wait');
assert.equal(playbackCorrection({ ...input, playback: { ...playback, anchorServerMs: 2000 } }).waitMs, 1000);
assert.equal(playbackCorrection({ ...input, duration: 3, currentTime: 2.9 }).target, 2.95);
assert.equal(playbackCorrection({ ...input, duration: 0.01 }).target, 0);
for (const gate of [{ blocked: true }, { ready: false }, { clockFresh: false }]) {
  assert.equal(playbackCorrection({ ...input, currentTime: 1, force: true, ...gate }).action, 'none');
}

console.log('playback correction and clock freshness checks passed');
