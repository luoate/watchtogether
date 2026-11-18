// Prefetch hook: warms the next queued video variant without starting a decoder.
// The scheduler watches media seconds, not a clock, so it backs off when the
// visible video is still filling, stops once the next item has a useful head
// start, and does nothing on Save-Data or a slow mobile link.

import { useEffect, useRef } from 'react';
import { PREFETCH_TARGET_SECONDS, PREFETCH_MIN_START_SECONDS } from './constants.js';

const PREFETCH_HEAD_SECONDS_SOLO = 2;
const PREFETCH_HEAD_SECONDS_SHARED = 8;
const PREFETCH_MIN_START_SOLO = 1.5;
const PREFETCH_POLL_MS = 800;
const PREFETCH_BACKOFF_MS = 2500;

export function usePrefetch({ nextItem, qualityPref, joined, localEnabled, isSoloRoom }) {
  const prefetchRef = useRef(null);

  const prefetchUrl = localEnabled && joined && nextItem?.variants?.length
    ? nextItem.variants[qualityPref === 'data' ? nextItem.variants.length - 1 : 0]?.url || ''
    : '';

  useEffect(() => {
    const video = prefetchRef.current;
    if (!video || !prefetchUrl) return undefined;
    const connection = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
    const effectiveType = String(connection?.effectiveType || '');
    if (connection?.saveData || /(^|-)2g$/.test(effectiveType) || effectiveType === '3g') return undefined;
    if (document.visibilityState !== 'visible') return undefined;

    const headSeconds = isSoloRoom ? PREFETCH_HEAD_SECONDS_SOLO : PREFETCH_HEAD_SECONDS_SHARED;
    const minStart = isSoloRoom ? PREFETCH_MIN_START_SOLO : PREFETCH_MIN_START_SECONDS;

    let cancelled = false;
    let warming = false;
    let timer = null;

    function bufferedSeconds() {
      try {
        const end = video.buffered.length ? video.buffered.end(video.buffered.length - 1) : 0;
        const dur = video.duration && Number.isFinite(video.duration) ? Math.min(end, video.duration) : end;
        return dur;
      } catch { return 0; }
    }

    function schedule(delay) {
      clearTimeout(timer);
      timer = setTimeout(tick, delay);
    }

    function tick() {
      if (cancelled) return;
      if (document.visibilityState !== 'visible') {
        video.preload = 'metadata';
        schedule(3000);
        return;
      }
      if (bufferedSeconds() >= PREFETCH_TARGET_SECONDS) {
        video.preload = 'metadata';
        return;
      }
      const main = document.querySelector('.player video');
      const mainStarved = !main
        || main.paused
        || main.currentTime < minStart
        || (() => {
          try {
            let ahead = 0;
            for (let i = 0; i < main.buffered.length; i++) {
              if (main.buffered.start(i) <= main.currentTime && main.buffered.end(i) >= main.currentTime) {
                ahead = main.buffered.end(i) - main.currentTime;
              }
            }
            return ahead < headSeconds;
          } catch { return true; }
        })()
        || main.readyState < 3
        || main.seeking;
      if (mainStarved) {
        video.preload = 'metadata';
        schedule(PREFETCH_BACKOFF_MS);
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

    const startTimer = setTimeout(tick, minStart * 1000);
    return () => {
      cancelled = true;
      clearTimeout(startTimer);
      clearTimeout(timer);
      try { video.removeAttribute('src'); video.load(); } catch { /* Detached. */ }
    };
  }, [prefetchUrl, joined, localEnabled, isSoloRoom]);

  return { prefetchRef, prefetchUrl };
}