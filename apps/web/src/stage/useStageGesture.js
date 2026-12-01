// Stage gestures: vertical swipes select adjacent items. The slider owns seeking.
//
// Pointer moves are written straight to the card's transform — no state per
// frame — so a drag never re-renders the room. Only pointer-up hands control
// back to React by invoking the same queue/seek functions the buttons use.

import { useCallback, useEffect, useRef } from 'react';

const DEAD_ZONE = 12;
const AXIS_RATIO = 1.08;
const SWIPE = 72;
const THROTTLE = 360;
const MAX_OFFSET_RATIO = 0.32;
const MAX_OFFSET_PX = 180;
const FOLLOW = 0.9;
const EDGE_FOLLOW = 0.35;
const BACK_MS = 220;
const CLICK_SUPPRESS_MS = 450;
const LONG_PRESS_MS = 380;

// Anything interactive inside the picture keeps its own pointer handling:
// pills, error cards, the media controls and any panel that overflows it.
const IGNORE = 'button, a, input, textarea, select, label, [role="button"], [role="menu"], [role="dialog"], .transport, .side, .queue-block, .stage-dock, .media-error';

export function useStageGesture({
  enabled, itemId, prevId, nextId,
  videoRef,
  trackRef,
  canPrev,
  canNext,
  canHoldRate = false,
  baseRate = 1,
  onPrev,
  onNext,
  onHoldRateStart,
  onHoldRateEnd,
  onBlocked,
  onGestureStart,
}) {
  // Handlers and flags change every render; the listeners are installed once
  // per gesture, so they read the latest values through this bag.
  const latestRef = useRef({});
  latestRef.current = {
    enabled, itemId, prevId, nextId,
    videoRef,
    trackRef,
    canPrev,
    canNext,
    canHoldRate,
    baseRate,
    onPrev,
    onNext,
    onHoldRateStart,
    onHoldRateEnd,
    onBlocked,
    onGestureStart,
  };

  const gestureRef = useRef(null);
  const suppressClickUntilRef = useRef(0);
  const lastFlipAtRef = useRef(0);
  const lastFlipMetaRef = useRef(null);
  const cleanupRef = useRef(null);
  const cancelRef = useRef(null);

  const detach = useCallback(() => {
    if (!cleanupRef.current) return;
    cleanupRef.current();
    cleanupRef.current = null;
  }, []);

  useEffect(() => () => { cancelRef.current?.(); }, [enabled, itemId, canHoldRate]);

  const onPointerDown = useCallback((event) => {
    const api = latestRef.current;
    if (!api.enabled) return;
    // Menus and dialogs that are rendered as native <dialog> take precedence
    // even before React has re-rendered with the flag that disables gestures.
    if (document.querySelector('dialog[open]')) return;
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    if (event.target?.closest?.(IGNORE)) return;
    if (gestureRef.current) return;

    const video = api.videoRef.current;
    const frame = event.currentTarget;
    if (!frame) return;

    const gesture = {
      pointerId: event.pointerId,
      frame,
      // The card rail, when the stage renders one. Its baseline is one card
      // above the viewport, so a plain translate is all it needs.
      target: api.trackRef?.current || frame,
      startX: event.clientX,
      startY: event.clientY,
      axis: null,
      dx: 0,
      dy: 0,
      offset: 0,
      maxOffset: Math.min(frame.clientHeight * MAX_OFFSET_RATIO, MAX_OFFSET_PX),
      savedRate: Number(video?.playbackRate) || 1,
      moved: false,
      holdTimer: null,
    };
    gestureRef.current = gesture;

    try { frame.setPointerCapture(event.pointerId); } catch { /* Not capturable. */ }

    const reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true;

    function clearHoldTimer() {
      if (gesture.holdTimer) {
        window.clearTimeout(gesture.holdTimer);
        gesture.holdTimer = null;
      }
    }

    if (api.canHoldRate && video && !video.paused && !video.ended) {
      gesture.holdTimer = window.setTimeout(() => {
        gesture.holdTimer = null;
        if (gestureRef.current !== gesture || gesture.axis || gesture.moved || !latestRef.current.enabled
          || latestRef.current.itemId !== api.itemId || !latestRef.current.canHoldRate) return;
        gesture.axis = 'hold-rate';
        gesture.savedRate = Number(video.playbackRate) || 1;
        try { video.playbackRate = 2; } catch { /* Ignore if not ready. */ }
        suppressClickUntilRef.current = Number.POSITIVE_INFINITY;
        api.onHoldRateStart?.(2);
      }, LONG_PRESS_MS);
    }

    function resetTarget(targetEl) {
      if (!targetEl) return;
      if (reduceMotion) {
        targetEl.style.transition = 'none';
        targetEl.style.transform = '';
        return;
      }
      targetEl.style.transition = `transform ${BACK_MS}ms cubic-bezier(0.22, 0.61, 0.36, 1)`;
      targetEl.style.transform = '';
      window.setTimeout(() => {
        if (targetEl.style.transform === '') targetEl.style.transition = '';
      }, BACK_MS + 40);
    }

    function handleMove(moveEvent) {
      if (moveEvent.pointerId !== gesture.pointerId) return;
      if (gesture.axis === 'hold-rate') return;
      const dx = moveEvent.clientX - gesture.startX;
      const dy = moveEvent.clientY - gesture.startY;
      gesture.dx = dx;
      gesture.dy = dy;

      if (!gesture.axis) {
        if (Math.abs(dx) < DEAD_ZONE && Math.abs(dy) < DEAD_ZONE) return;
        clearHoldTimer();
        gesture.moved = true;
        if (Math.abs(dx) > Math.abs(dy) * AXIS_RATIO) {
          gesture.axis = 'horizontal';
          return;
        } else if (Math.abs(dy) > Math.abs(dx) * AXIS_RATIO) {
          gesture.axis = 'vertical';
        } else {
          return;
        }
        suppressClickUntilRef.current = performance.now() + CLICK_SUPPRESS_MS;
        // A recognized gesture is viewer activity: bring the floating controls
        // back so they never vanish mid-swipe.
        api.onGestureStart?.();
      }

      if (gesture.axis === 'vertical') {
        const hasTarget = dy < 0 ? api.canNext : api.canPrev;
        const follow = hasTarget ? FOLLOW : EDGE_FOLLOW;
        gesture.offset = Math.max(-gesture.maxOffset, Math.min(gesture.maxOffset, dy * follow));
        gesture.target.style.transition = 'none';
        gesture.target.style.transform = `translate3d(0, ${gesture.offset}px, 0)`;
        moveEvent.preventDefault();
      }
    }

    function finish(upEvent, cancelled = false) {
      if (upEvent.pointerId !== gesture.pointerId) return;
      clearHoldTimer();
      detach();
      gestureRef.current = null;

      if (gesture.axis === 'hold-rate') {
        const currentVideo = latestRef.current.videoRef.current;
        const restoreRate = latestRef.current.baseRate || gesture.savedRate || 1;
        if (currentVideo === video && latestRef.current.itemId === api.itemId) {
          try { currentVideo.playbackRate = restoreRate; } catch { /* Ignore. */ }
        }
        suppressClickUntilRef.current = performance.now() + CLICK_SUPPRESS_MS;
        latestRef.current.onHoldRateEnd?.();
        return;
      }

      if (gesture.moved) suppressClickUntilRef.current = performance.now() + CLICK_SUPPRESS_MS;
      if (!latestRef.current.enabled || latestRef.current.itemId !== api.itemId) cancelled = true;

      const now = performance.now();
      const canFlip = !cancelled
        && gesture.axis === 'vertical'
        && Math.abs(gesture.dy) >= SWIPE
        && now - lastFlipAtRef.current >= THROTTLE;
      const dir = gesture.dy < 0 ? 'next' : 'prev';
      const targetKey = dir === 'next' ? 'nextId' : 'prevId';
      if (latestRef.current[targetKey] !== api[targetKey]) { resetTarget(gesture.target); return; }
      const hasTarget = dir === 'next' ? api.canNext : api.canPrev;

      if (canFlip && hasTarget) {
        if (gesture.target) {
          gesture.target.style.transition = 'none';
          gesture.target.style.transform = '';
        }
        lastFlipAtRef.current = now;
        lastFlipMetaRef.current = { dir, offset: gesture.offset, at: now };
        if (dir === 'next') latestRef.current.onNext?.();
        else latestRef.current.onPrev?.();
        return;
      }

      resetTarget(gesture.target);
      // A cancelled pointer never flips: the browser took the gesture (scroll,
      // system back swipe) and the card just springs back.
      if (cancelled || gesture.axis !== 'vertical' || Math.abs(gesture.dy) < SWIPE) return;
      if (now - lastFlipAtRef.current < THROTTLE) return;
      lastFlipAtRef.current = now;
      api.onBlocked?.(dir);
    }
    function handleUp(upEvent) { finish(upEvent, false); }
    function handleCancel(cancelEvent) { finish(cancelEvent, true); }

    const cancelOnBlur = () => finish({ pointerId: gesture.pointerId }, true);
    cancelRef.current = cancelOnBlur;
    window.addEventListener('blur', cancelOnBlur);
    window.addEventListener('pointermove', handleMove, { passive: false });
    window.addEventListener('pointerup', handleUp);
    window.addEventListener('pointercancel', handleCancel);
    cleanupRef.current = () => {
      cancelRef.current = null;
      clearHoldTimer();
      window.removeEventListener('blur', cancelOnBlur);
      window.removeEventListener('pointermove', handleMove);
      window.removeEventListener('pointerup', handleUp);
      window.removeEventListener('pointercancel', handleCancel);
    };
  }, [detach]);

  // A drag ends with a click on the picture; that click must not also toggle
  // the transport. Returns true once per suppressed click.
  const consumeClickSuppression = useCallback(() => {
    if (performance.now() >= suppressClickUntilRef.current) return false;
    suppressClickUntilRef.current = 0;
    return true;
  }, []);

  // The track skips its enter animation when the swipe just played one out.
  const wasGestureFlip = useCallback(() => (
    performance.now() - lastFlipAtRef.current < CLICK_SUPPRESS_MS
  ), []);

  const consumeGestureFlip = useCallback(() => {
    const meta = lastFlipMetaRef.current;
    if (!meta || performance.now() - meta.at >= CLICK_SUPPRESS_MS) return null;
    lastFlipMetaRef.current = null;
    return meta;
  }, []);

  return { onPointerDown, consumeClickSuppression, wasGestureFlip, consumeGestureFlip };
}
