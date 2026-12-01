import { roomPositionMs } from './playback-clock.js';

export const CLOCK_TTL_MS = 45_000;
// Deliberately loose: a visible rewind is worse than a second of drift.
export const NOOP_DRIFT_MS = 1200;
export const NUDGE_SAMPLE_MS = 1600;
export const SEEK_FORWARD_MS = 6000;
export const SEEK_BACKWARD_MS = 12000;
export const EMERGENCY_SEEK_MS = 30000;
export const SEEK_COOLDOWN_MS = 10000;
export const PAUSED_SEEK_MS = 2000;
// A remote pause freezes everyone on the same frame instead of tolerating the
// loose steady-state dead zone.
export const PAUSE_ALIGN_MS = 250;
export const START_GRACE_MS = 1500;
export const END_GUARD_MS = 1000;

export function clockIsFresh(sampleAt, now) {
  return sampleAt > 0 && now >= sampleAt && now - sampleAt < CLOCK_TTL_MS;
}

// Stateful policy, independent of the media element. Only sampled ticks count
// toward sustained drift; incoming messages merely replace the latest target.
// The policy prefers small rate nudges and a loose dead zone over frequent
// seeking, and it never moves a finished element or rewinds one across the
// last second of the video.
export function playbackCorrection(input, previous = {}) {
  const { playback, now, currentTime = 0, duration, ready = false,
    blocked = false, clockFresh = false, force = false, sampled = false,
    ended = false, graceUntil = 0, pauseAlign = false, supportsRateNudge = true } = input;
  const rate = playback?.rate || 1;
  const raw = roomPositionMs(playback, now) / 1000;
  const target = Math.max(0, Number.isFinite(duration) && duration > 0 ? Math.min(raw, Math.max(0, duration - 0.05)) : raw);
  const delta = target - currentTime;
  const magnitudeMs = Math.abs(delta) * 1000;
  const direction = delta >= 0 ? 1 : -1;
  const durationMs = Number.isFinite(duration) && duration > 0 ? duration * 1000 : 0;
  const nearEnd = durationMs > 0
    && (durationMs - currentTime * 1000 <= END_GUARD_MS || durationMs - target * 1000 <= END_GUARD_MS);
  const state = { ...previous };
  const result = { action: 'none', rate, target, delta, state };
  if (playback && !playback.paused && playback.anchorServerMs > now) return { ...result, action: 'wait', waitMs: playback.anchorServerMs - now };
  if (!playback || !Number.isFinite(target) || blocked || !ready || !clockFresh) return result;

  // An explicit request (the "follow" button or a remote seek) is immediate.
  // Nothing else may touch a finished element: calling play() on one restarts
  // it at 0, which is exactly the rewind viewers see at the end of a video.
  if (force) {
    state.lastSeekAt = now;
    state.samples = 0;
    state.sampleDirection = 0;
    state.nudging = false;
    return { ...result, action: 'seek' };
  }
  // The startup grace only holds back hard seeks; a rate nudge may converge a
  // late viewer from the first second instead of waiting the window out.
  if (ended || nearEnd) return result;
  if (magnitudeMs <= NOOP_DRIFT_MS && !pauseAlign) {
    state.nudging = false;
    state.samples = 0;
    state.sampleDirection = 0;
    return result;
  }
  if (sampled) {
    if (magnitudeMs < NUDGE_SAMPLE_MS) {
      state.samples = 0;
      state.sampleDirection = 0;
    } else if (state.sampleDirection === direction) {
      state.samples = (state.samples || 0) + 1;
    } else {
      // A direction change must build its own run of samples; otherwise one
      // stale target could trigger a backwards seek.
      state.sampleDirection = direction;
      state.samples = 1;
    }
  }

  // Startup grace lets a freshly selected item settle before any automatic
  // seek. Sustained drift may still be corrected by a rate nudge.
  const inGrace = now < graceUntil;
  if (playback.paused) {
    if (inGrace && !pauseAlign) return result;
    // A delayed "paused at the end" broadcast must not drag a viewer across
    // the last second of the video, and small pause offsets are not worth a
    // visible jump. An explicit remote pause is different: everyone should
    // freeze on the same picture, so it aligns down to a quarter second and
    // skips the steady-state cooldown.
    const pauseTolerance = pauseAlign ? PAUSE_ALIGN_MS : PAUSED_SEEK_MS;
    if (magnitudeMs < pauseTolerance || nearEnd) return result;
    if (pauseAlign || now - (state.lastSeekAt ?? -Infinity) >= SEEK_COOLDOWN_MS) {
      state.lastSeekAt = now;
      state.samples = 0;
      state.sampleDirection = 0;
      state.nudging = false;
      return { ...result, action: 'seek' };
    }
    return result;
  }

  if (!inGrace) {
    const threshold = direction > 0 ? SEEK_FORWARD_MS : SEEK_BACKWARD_MS;
    // Forward drift is usually pacing; backward drift is usually a stale
    // target, so it must be confirmed by a second sample.
    // Iframe players with discrete rates cannot converge with a ±6% nudge.
    // Wait for three consistent samples before jumping for moderate drift.
    const discreteCorrection = !supportsRateNudge && magnitudeMs >= 2500
      && state.sampleDirection === direction && state.samples >= 3;
    const sufficient = discreteCorrection || magnitudeMs >= EMERGENCY_SEEK_MS
      || (magnitudeMs >= threshold && (direction > 0 || (state.samples || 0) >= 2));
    if (sufficient && !nearEnd && now - (state.lastSeekAt ?? -Infinity) >= SEEK_COOLDOWN_MS) {
      state.lastSeekAt = now;
      state.samples = 0;
      state.sampleDirection = 0;
      state.nudging = false;
      return { ...result, action: 'seek' };
    }
  }

  if (supportsRateNudge && (state.nudging || (state.samples || 0) >= 2)) {
    state.nudging = true;
    return { ...result, action: 'rate', rate: rate * (1 + Math.max(-0.06, Math.min(0.06, delta * 0.06))) };
  }
  return result;
}
