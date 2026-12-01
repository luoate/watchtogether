import { useEffect, useRef } from 'react';
import { bufferedAhead } from '../room-sync.js';
import { qualityIndex } from './quality.js';
import { PREFETCH_TARGET_SECONDS, PREFETCH_MIN_START_SECONDS } from './constants.js';

const PREFETCH_HEAD_SECONDS = 4;
const WARM_AHEAD_SECONDS = 3;

export function shouldSkipPrefetch(connection) {
  if (!connection) return false;
  const effectiveType = String(connection.effectiveType || '');
  return Boolean(connection.saveData || /(^|-)2g$/.test(effectiveType) || effectiveType === '3g');
}

export function shouldWarmTwoAhead(connection) {
  return Boolean(connection && !connection.saveData
    && ['4g', '5g', 'ethernet'].includes(connection.effectiveType));
}

export function mainVideoReady(main, { headSeconds, minStart }) {
  if (!main || main.error || main.seeking || main.readyState < 3) return false;
  if (main.ended) return true;
  const position = main.currentTime || 0;
  const ahead = bufferedAhead(main, position);
  const remaining = main.duration - position;
  if (ahead > 0 && Number.isFinite(remaining) && remaining > 0 && ahead >= remaining - 0.5) return true;
  return ahead >= headSeconds && (main.paused || position >= minStart);
}

export function prefetchTargetReached(video, targetSeconds = PREFETCH_TARGET_SECONDS) {
  if (!video || video.error) return false;
  const dur = video.duration;
  const goal = Number.isFinite(dur) && dur > 0
    ? Math.min(targetSeconds, dur > 1 ? dur - 0.5 : dur * 0.9)
    : targetSeconds;
  return bufferedAhead(video, 0) >= goal;
}

// Each queued item owns its element and cleanup, so appending another item
// doesn't discard the buffer of the immediate successor.
function useQueuedPreload({ url, mainRef, target, minStart, isSoloRoom,
  precedingRef, precedingTarget, precedingUrl }) {
  const ref = useRef(null);
  useEffect(() => {
    const video = ref.current;
    if (!video || !url) return undefined;
    const connection = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
    let timer;
    const startDelay = isSoloRoom ? 400 : 1000;

    function release() {
      if (!video.hasAttribute('src')) return;
      video.preload = 'none';
      video.removeAttribute('src');
      video.load();
    }

    function allowed() {
      return document.visibilityState === 'visible' && navigator.onLine !== false
        && (precedingRef ? shouldWarmTwoAhead(connection) : !shouldSkipPrefetch(connection));
    }

    function tick() {
      if (!allowed()) {
        release();
        return;
      }
      if (video.error || prefetchTargetReached(video, target)) {
        video.preload = 'metadata';
        return;
      }
      const ready = mainVideoReady(mainRef.current, { headSeconds: PREFETCH_HEAD_SECONDS, minStart });
      const precedingReady = !precedingRef || (precedingRef.current?.getAttribute('src') === precedingUrl
        && prefetchTargetReached(precedingRef.current, precedingTarget));
      if (ready && precedingReady) {
        if (!video.hasAttribute('src')) {
          video.preload = 'auto';
          video.src = url;
          video.load();
        }
        timer = setTimeout(tick, 800);
      } else {
        release();
        timer = setTimeout(tick, isSoloRoom ? 1000 : 2000);
      }
    }

    function refresh() {
      clearTimeout(timer);
      if (allowed()) timer = setTimeout(tick, startDelay);
      else release();
    }

    document.addEventListener('visibilitychange', refresh);
    connection?.addEventListener?.('change', refresh);
    window.addEventListener('online', refresh);
    window.addEventListener('offline', refresh);
    refresh();
    return () => {
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', refresh);
      connection?.removeEventListener?.('change', refresh);
      window.removeEventListener('online', refresh);
      window.removeEventListener('offline', refresh);
      release();
    };
  }, [url, mainRef, target, minStart, isSoloRoom, precedingRef, precedingTarget, precedingUrl]);
  return ref;
}

export function usePrefetch({
  nextItem, aheadItem, qualityPref, joined, localEnabled, isSoloRoom, mainRef,
  targetSeconds = PREFETCH_TARGET_SECONDS,
  minStartSeconds = PREFETCH_MIN_START_SECONDS,
}) {
  function variantUrl(item) {
    const variants = item?.variants;
    if (!localEnabled || !joined || targetSeconds <= 0 || !variants?.length) return '';
    return variants[qualityIndex(variants, qualityPref)]?.url || '';
  }
  const prefetchUrl = variantUrl(nextItem);
  const warmUrl = prefetchUrl ? variantUrl(aheadItem) : '';
  const options = { mainRef, minStart: minStartSeconds, isSoloRoom };
  const prefetchRef = useQueuedPreload({ ...options, url: prefetchUrl, target: targetSeconds });
  const warmRef = useQueuedPreload({ ...options, url: warmUrl, target: Math.min(WARM_AHEAD_SECONDS, targetSeconds),
    precedingRef: prefetchRef, precedingTarget: targetSeconds, precedingUrl: prefetchUrl });
  return { prefetchRef, prefetchUrl, warmRef, warmUrl };
}
