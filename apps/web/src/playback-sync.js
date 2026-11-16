import { roomPositionMs } from './playback-clock.js';

export const CLOCK_TTL_MS = 45_000;
export function clockIsFresh(sampleAt, now) {
  return sampleAt > 0 && now >= sampleAt && now - sampleAt < CLOCK_TTL_MS;
}

// Stateful policy, independent of the media element. Only sampled ticks count
// toward sustained drift; incoming messages merely replace the latest target.
export function playbackCorrection(input, previous = {}) {
  const { playback, now, currentTime = 0, duration, ready = false,
    blocked = false, clockFresh = false, force = false, sampled = false } = input;
  const rate = playback?.rate || 1;
  const raw = roomPositionMs(playback, now) / 1000;
  const target = Math.max(0, Number.isFinite(duration) && duration > 0 ? Math.min(raw, Math.max(0, duration - 0.05)) : raw);
  const delta = target - currentTime;
  const state = { ...previous };
  const result = { action: 'none', rate, target, delta, state };
  if (playback && !playback.paused && playback.anchorServerMs > now) return { ...result, action: 'wait', waitMs: playback.anchorServerMs - now };
  if (!playback || !Number.isFinite(target) || blocked || !ready || !clockFresh) return result;
  const magnitude = Math.abs(delta);
  if (magnitude <= 0.4) { state.nudging = false; state.samples = 0; return result; }
  if (sampled) state.samples = magnitude >= 0.9 ? (state.samples || 0) + 1 : 0;
  if (force || playback.paused || magnitude >= 4) {
    if (force || playback.paused || now - (state.lastSeekAt ?? -Infinity) >= 5000) {
      state.lastSeekAt = now;
      state.samples = 0;
      state.nudging = false;
      return { ...result, action: 'seek' };
    }
    return result;
  }
  if (state.nudging || (state.samples || 0) >= 2) {
    state.nudging = true;
    return { ...result, action: 'rate', rate: rate * (1 + Math.max(-0.06, Math.min(0.06, delta * 0.06))) };
  }
  return result;
}
