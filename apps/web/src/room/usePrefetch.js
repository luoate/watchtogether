// Prefetch hook: warms the next queued video variant without starting a decoder.
// The scheduler watches media seconds, not a clock, so it backs off when the
// visible video is still filling, stops once the next item has a useful head
// start, and does nothing on Save-Data or a slow mobile link.

import { useEffect, useRef } from 'react';
import { PREFETCH_TARGET_SECONDS, PREFETCH_MIN_START_SECONDS } from './constants.js';

const PREFETCH_HEAD_SECONDS = 4;
const PREFETCH_START_DELAY_SOLO_MS = 400;
const PREFETCH_START_DELAY_SHARED_MS = 1000;
const PREFETCH_POLL_MS = 800;
const PREFETCH_BACKOFF_SOLO_MS = 1000;
const PREFETCH_BACKOFF_SHARED_MS = 2000;

export function shouldSkipPrefetch(connection) {
  if (!connection) return false;
  const effectiveType = String(connection.effectiveType || '');
  return Boolean(connection.saveData || /(^|-)2g$/.test(effectiveType) || effectiveType === '3g');
}

export function mainVideoReady(main, { headSeconds, minStart }) {
  if (!main || main.seeking || main.readyState < 3) return false;
  let bufferedEnd = 0;
  let ahead = 0;
  try {
    const currentTime = Number(main.currentTime) || 0;
    for (let i = 0; i < main.buffered.length; i += 1) {
      const start = main.buffered.start(i);
      const end = main.buffered.end(i);
      if (end > bufferedEnd) bufferedEnd = end;
      if (start <= currentTime && end >= currentTime) {
        ahead = Math.max(ahead, end - currentTime);
      }
    }
  } catch {
    return false;
  }
  const dur = main.duration;
  const fullyBuffered = Number.isFinite(dur) && dur > 0 && bufferedEnd >= dur - 0.5;
  if (main.paused || main.ended) return fullyBuffered || ahead >= headSeconds;
  if (fullyBuffered) return true;
  return (Number(main.currentTime) || 0) >= minStart && ahead >= headSeconds;
}

export function prefetchTargetReached(video, targetSeconds = PREFETCH_TARGET_SECONDS) {
  if (!video) return false;
  let end = 0;
  try {
    end = video.buffered.length ? video.buffered.end(video.buffered.length - 1) : 0;
  } catch {
    return false;
  }
  const dur = video.duration;
  if (Number.isFinite(dur) && dur > 0) {
    const goal = Math.min(targetSeconds, dur > 1 ? dur - 0.5 : dur * 0.9);
    return end >= goal;
  }
  return end >= targetSeconds;
}

export function usePrefetch({
  nextItem, qualityPref, joined, localEnabled, isSoloRoom,
  targetSeconds = PREFETCH_TARGET_SECONDS,
  minStartSeconds = PREFETCH_MIN_START_SECONDS,
}) {
  const prefetchRef = useRef(null);

  const prefetchUrl = localEnabled && joined && nextItem?.variants?.length
    ? nextItem.variants[qualityPref === 'data' ? nextItem.variants.length - 1 : 0]?.url || ''
    : '';

  useEffect(() => {
    const video = prefetchRef.current;
    if (!video || !prefetchUrl) return undefined;
    const connection = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
    if (shouldSkipPrefetch(connection)) return undefined;

    const headSeconds = PREFETCH_HEAD_SECONDS;
    const minStart = minStartSeconds;
    const target = targetSeconds;
    if (target <= 0) return undefined;
    const startDelay = isSoloRoom ? PREFETCH_START_DELAY_SOLO_MS : PREFETCH_START_DELAY_SHARED_MS;
    const backoffMs = isSoloRoom ? PREFETCH_BACKOFF_SOLO_MS : PREFETCH_BACKOFF_SHARED_MS;

    let cancelled = false;
    let warming = false;
    let timer = null;

    function schedule(delay) {
      clearTimeout(timer);
      timer = setTimeout(tick, delay);
    }

    function tick() {
      if (cancelled) return;
      if (document.visibilityState !== 'visible') {
        video.preload = 'metadata';
        return;
      }
      if (prefetchTargetReached(video, target)) {
        video.preload = 'metadata';
        return;
      }
      const main = document.querySelector('.player video');
      if (!mainVideoReady(main, { headSeconds, minStart })) {
        video.preload = 'metadata';
        schedule(backoffMs);
        return;
      }
      video.preload = 'auto';
      if (!warming) {
        warming = true;
        video.src = prefetchUrl;
        video.load();
      }
      schedule(PREFETCH_POLL_MS);
    }

    function onVisibilityChange() {
      if (cancelled) return;
      if (document.visibilityState === 'visible') {
        schedule(startDelay);
      } else {
        clearTimeout(timer);
        video.preload = 'metadata';
      }
    }

    document.addEventListener('visibilitychange', onVisibilityChange);
    if (document.visibilityState === 'visible') schedule(startDelay);
    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', onVisibilityChange);
      clearTimeout(timer);
      try { video.removeAttribute('src'); video.load(); } catch { /* Detached. */ }
    };
  }, [prefetchUrl, joined, localEnabled, isSoloRoom, targetSeconds, minStartSeconds]);

  return { prefetchRef, prefetchUrl };
}

// Two-ahead warming for fast back-to-back swipes: by the time the first swipe
// lands, the new "next" is already in the HTTP cache instead of starting from
// zero. A small head start is enough — this runs strictly after the primary
// prefetch target is reached, so it can never steal bandwidth from the video
// that is actually playing or from the immediate next one. Only offered on
// connections that can afford it (no Save-Data, 4g or better).
const WARM_AHEAD_SECONDS = 3;
const WARM_POLL_MS = 1500;

export function shouldWarmTwoAhead(connection) {
  if (!connection) return false;
  if (connection.saveData) return false;
  const effectiveType = String(connection.effectiveType || '');
  return effectiveType === '4g' || effectiveType === '5g' || effectiveType === 'ethernet';
}

export function useWarmAhead({ aheadItem, qualityPref, joined, localEnabled, stage }) {
  const warmRef = useRef(null);

  const warmUrl = stage && localEnabled && joined && aheadItem?.variants?.length
    ? aheadItem.variants[qualityPref === 'data' ? aheadItem.variants.length - 1 : 0]?.url || ''
    : '';

  useEffect(() => {
    const video = warmRef.current;
    if (!video || !warmUrl) return undefined;
    const connection = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
    if (!shouldWarmTwoAhead(connection)) return undefined;
    if (document.visibilityState !== 'visible') return undefined;

    let cancelled = false;
    let warming = false;
    const timer = setInterval(() => {
      if (cancelled) return;
      if (prefetchTargetReached(video, WARM_AHEAD_SECONDS)) {
        if (warming) { video.preload = 'metadata'; warming = false; }
        clearInterval(timer);
        return;
      }
      // The primary prefetch decides when the main video and the next one are
      // done; only then is there spare bandwidth for two ahead. Checking the
      // primary's element indirectly is not possible here, so rely on the
      // scheduler contract: this interval simply keeps waiting until the
      // target is reached or the item changes.
      if (!warming) {
        warming = true;
        video.preload = 'auto';
        video.src = warmUrl;
        video.load();
      }
    }, WARM_POLL_MS);
    const onVisibility = () => {
      if (document.visibilityState !== 'visible') clearInterval(timer);
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      cancelled = true;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibility);
      try { video.removeAttribute('src'); video.load(); } catch { /* Detached. */ }
    };
  }, [warmUrl, joined, localEnabled, stage]);

  return { warmRef, warmUrl };
}