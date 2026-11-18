// Shared constants used across multiple room hooks. Extracted from App.jsx
// so they can be imported without pulling in the full component.

/** Seconds of the next queued video to keep buffered. Buffering is measured
 *  in media seconds rather than wall-clock time, so a slow link warms the next
 *  item for as long as it takes without stealing the current one's bandwidth. */
export const PREFETCH_TARGET_SECONDS = 10;

/** Start prefetching the next item after this many seconds of the current one
 *  have played. Small values work for solo rooms (the bytes are only for one
 *  screen); shared rooms give the current item more head start so a faster
 *  local link does not starve remote viewers. */
export const PREFETCH_MIN_START_SECONDS = 4;

/** Client-side cap for search queries before sending to the computer agent. */
export const MAX_SEARCH_QUERY = 120;

/** Display label for each room mode; unknown modes fall back to the raw value. */
export const ROOM_MODE_LABEL = { solo: '单人', shared: '一起看', public: '公开' };


/** How long a routine status toast stays visible. Override by setting a
 *  value > 120 in the message itself. */
export const TOAST_DURATION_SHORT_MS = 2400;
export const TOAST_DURATION_LONG_MS = 3600;


/** Toast messages longer than this use TOAST_DURATION_LONG_MS. */
export const TOAST_LONG_THRESHOLD = 120;


/** How long a routine toast message waits before disappearing (ms). Pass a
 *  message > 120 chars to get TOAST_DURATION_LONG_MS instead. */
export function toastDuration(message) {
  return String(message || '').length > TOAST_LONG_THRESHOLD
    ? TOAST_DURATION_LONG_MS
    : TOAST_DURATION_SHORT_MS;
}