// Seek interaction state machine. All mutable state lives in refs so edits
// never cause a re-render. The <input ref> is also held here so drag handlers
// can read its committed DOM value on pointer-up without prop drilling.

import { useCallback, useEffect, useRef } from 'react';

const SEEK_FALLBACK_MS = 420;
const SEEK_KEY_DEBOUNCE_MS = 150;
const SEEK_LIVE_THROTTLE_MS = 140;

export function useSeek({ videoRef, seekRef, onCommit }) {
  const onCommitRef = useRef(onCommit);
  onCommitRef.current = onCommit;
  const {
    seekValueRef,
    seekCommittedRef,
    pointerActiveRef,
    seekFallbackTimerRef,
    seekKeyDebounceRef,
    seekLiveRef,
    bufferedRangeEndRef,
    seekInputRef,
  } = seekRef;

  // Clear all pending timers without changing seek state.
  const clearSeekTimers = useCallback(() => {
    if (seekFallbackTimerRef.current) {
      clearTimeout(seekFallbackTimerRef.current);
      seekFallbackTimerRef.current = null;
    }
    if (seekKeyDebounceRef.current) {
      clearTimeout(seekKeyDebounceRef.current);
      seekKeyDebounceRef.current = null;
    }
  }, [seekFallbackTimerRef, seekKeyDebounceRef]);

  // Where does the current buffer end, relative to `position`?
  // Reading .buffered here is cheap and never triggers a decode stall.
  const bufferedEndAt = useCallback((position) => {
    const el = videoRef.current;
    if (!el || !position || position <= 0) return 0;
    try {
      const ranges = el.buffered;
      for (let i = 0; i < ranges.length; i += 1) {
        if (ranges.start(i) <= position + 0.2 && ranges.end(i) >= position - 0.2) {
          bufferedRangeEndRef.current = ranges.end(i);
          return ranges.end(i);
        }
      }
    } catch { /* Source replaced mid-read. */ }
    return bufferedRangeEndRef.current;
  }, [videoRef, bufferedRangeEndRef]);

  // Start a seek: record the initial position and unpause the bar.
  const beginSeek = useCallback(() => {
    pointerActiveRef.current = true;
    seekValueRef.current = videoRef.current?.currentTime || 0;
    bufferedEndAt(seekValueRef.current);
  }, [pointerActiveRef, seekValueRef, videoRef, bufferedEndAt]);

  // Apply a target position from any input source — the range slider or the
  // stage gesture. Keeps the DOM slider in step so the thumb follows a gesture
  // drag exactly like it follows a pointer drag.
  const applySeekValue = useCallback((rawValue) => {
    const value = Number(rawValue);
    if (!Number.isFinite(value)) return;
    if (value === seekValueRef.current) return;
    if (value === seekCommittedRef.current.value && Date.now() - seekCommittedRef.current.at < 100) return;

    seekValueRef.current = value;

    // The accent fill is drawn from --progress; follow the thumb during a drag
    // instead of waiting for the next timeupdate.
    const input = seekInputRef.current;
    const max = Number(input?.max);
    if (input && Number.isFinite(max) && max > 0) {
      input.value = String(value);
      input.style.setProperty('--progress', `${Math.min(100, Math.max(0, (value / max) * 100))}%`);
    }

    const el = videoRef.current;
    const now = Date.now();
    const buffered = bufferedEndAt(value);
    const ready = (el?.readyState ?? 0) >= 2;
    const fresh = ready && value > 0 && buffered > 0 && value <= buffered;

    // Live seek: jump the picture for buffered positions immediately.
    if (pointerActiveRef.current && fresh && !el?.seeking
      && (now - seekLiveRef.current.at >= SEEK_LIVE_THROTTLE_MS || value < (seekLiveRef.current.value ?? Infinity) - 2)) {
      seekLiveRef.current = { at: now, value };
      el.currentTime = value;
    }

    if (seekFallbackTimerRef.current) clearTimeout(seekFallbackTimerRef.current);
    seekFallbackTimerRef.current = setTimeout(() => {
      seekFallbackTimerRef.current = null;
      if (!pointerActiveRef.current) (onCommitRef.current || endSeek)();
    }, SEEK_FALLBACK_MS);
  }, [seekValueRef, seekCommittedRef, pointerActiveRef, seekLiveRef, seekFallbackTimerRef, seekInputRef, videoRef, bufferedEndAt]);

  // Called on every <input type="range"> change while the user drags the seek bar.
  const onSeek = useCallback((event) => {
    applySeekValue(event.target.value);
  }, [applySeekValue]);

  // Debounce keyboard commits so a held arrow key lands a single seek.
  const commitSeekDebounced = useCallback(() => {
    clearTimeout(seekKeyDebounceRef.current);
    seekKeyDebounceRef.current = setTimeout(() => {
      seekKeyDebounceRef.current = null;
      (onCommitRef.current || endSeek)();
    }, SEEK_KEY_DEBOUNCE_MS);
  }, [seekKeyDebounceRef]);

  // Commit the drag to the video element. The caller is responsible for any
  // post-commit side-effects — typically serverNow() correction and sendSeek().
  // `options.value` is used by gesture scrubs, which never touch the <input>'s
  // own event stream; without it the committed position is read back from the
  // slider as before.
  const endSeek = useCallback((options = {}) => {
    if (seekFallbackTimerRef.current) { clearTimeout(seekFallbackTimerRef.current); seekFallbackTimerRef.current = null; }
    clearSeekTimers();

    const explicit = Number(options.value);
    if (Number.isFinite(explicit)) {
      seekValueRef.current = explicit;
      const input = seekInputRef.current;
      const max = Number(input?.max);
      if (input) input.value = String(explicit);
      if (input && Number.isFinite(max) && max > 0) {
        input.style.setProperty('--progress', `${Math.min(100, Math.max(0, (explicit / max) * 100))}%`);
      }
    } else {
      // Read back from DOM so the position cannot fall back to the pre-drag value.
      const inputValue = Number(seekInputRef.current?.value);
      if (Number.isFinite(inputValue)) seekValueRef.current = inputValue;
    }
    const value = seekValueRef.current;

    seekCommittedRef.current = { value, at: Date.now() };
    pointerActiveRef.current = false;
    seekLiveRef.current.value = null;

    try {
      if (videoRef.current) videoRef.current.currentTime = value;
    } catch { /* Metadata not ready. */ }
  }, [seekFallbackTimerRef, clearSeekTimers, seekInputRef, seekValueRef, seekCommittedRef, pointerActiveRef, seekLiveRef, videoRef]);

  // Pointer/touch/blur listeners live here so they survive pointer device
  // changes and browser tab closes during an active drag.
  useEffect(() => {
    function finishAnywhere() {
      if (!pointerActiveRef.current) return;
      pointerActiveRef.current = false;
      (onCommitRef.current || endSeek)();
    }
    function releasePointer() {
      pointerActiveRef.current = false;
    }
    window.addEventListener('pointerup', finishAnywhere);
    window.addEventListener('touchend', finishAnywhere);
    window.addEventListener('touchcancel', finishAnywhere);
    window.addEventListener('blur', releasePointer);
    return () => {
      window.removeEventListener('pointerup', finishAnywhere);
      window.removeEventListener('touchend', finishAnywhere);
      window.removeEventListener('touchcancel', finishAnywhere);
      window.removeEventListener('blur', releasePointer);
      clearSeekTimers();
    };
  }, [clearSeekTimers, pointerActiveRef]);

  return { beginSeek, onSeek, applySeekValue, endSeek, commitSeekDebounced, clearSeekTimers, bufferedEndAt, seekInputRef };
}

// Factory: create a stable flat object of plain refs once before the render,
// then pass the same object into both useSeek and any other call sites.

export function createSeekRefs() {
  return {
    seekValueRef: { current: 0 },
    seekCommittedRef: { current: { value: null, at: 0 } },
    pointerActiveRef: { current: false },
    seekFallbackTimerRef: { current: null },
    seekKeyDebounceRef: { current: null },
    seekLiveRef: { current: { at: 0, value: null } },
    bufferedRangeEndRef: { current: 0 },
    seekInputRef: { current: null },
  };
}