// Derive the room clock even when this device has no media element.
export function roomPositionMs(playback, now) {
  if (!playback) return 0;
  const position = Number(playback.positionMs) || 0;
  const elapsed = playback.paused ? 0 : Math.max(0, now - playback.anchorServerMs) * (playback.rate || 1);
  return Math.max(0, position + elapsed);
}
