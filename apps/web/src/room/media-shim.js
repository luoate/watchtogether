// Cross-platform playback shim. `videoRef.current` historically held a real
// <video> element; every consumer — the 1s sync loop, publishStatus, seek,
// quality handling — reads DOM-style properties off it. For YouTube items the
// ref now holds a shim object exposing the same property surface, backed by a
// YT.Player instance in the DOM. X items keep using the real element directly.

import { parseItemId } from '@wt/shared';

const OPEN = 1;
// YT.Player states: -1 unstarted, 0 ended, 1 playing, 2 paused, 3 buffering, 5 cued.
const YT_STATE = { UNSTARTED: -1, ENDED: 0, PLAYING: 1, PAUSED: 2, BUFFERING: 3, CUED: 5 };

let apiPromise = null;
let apiSeq = 0;

// Load the IFrame API once, on demand, so pure-X rooms never fetch it.
function loadIframeApi() {
  if (apiPromise) return apiPromise;
  apiPromise = new Promise((resolve) => {
    if (window.YT?.Player) {
      resolve(window.YT);
      return;
    }
    const previous = window.onYouTubeIframeAPIReady;
    window.onYouTubeIframeAPIReady = () => {
      if (typeof previous === 'function') previous();
      resolve(window.YT);
    };
    const script = document.createElement('script');
    script.src = 'https://www.youtube.com/iframe_api';
    script.async = true;
    document.head.appendChild(script);
    // Resolve with whatever exists after a generous timeout; a failed load
    // leaves the shim permanently not-ready and the error panel shows.
    setTimeout(() => resolve(window.YT || null), 15000);
  });
  return apiPromise;
}

function ytStateToFlags(state) {
  return {
    playing: state === YT_STATE.PLAYING,
    paused: state === YT_STATE.PAUSED || state === YT_STATE.UNSTARTED,
    ended: state === YT_STATE.ENDED,
    buffering: state === YT_STATE.BUFFERING,
  };
}

// The DOM-shaped object handed to videoRef.current for YouTube items. It is
// intentionally NOT a real element: code paths that need a genuine element
// (webkitEnterFullscreen, videoWidth) are gated behind `isYouTubeShim` checks
// at their call sites.
export function createYouTubeShim({ host, hostEl, itemId, onError, onReady, onStateChange, onAutoplayBlocked }) {
  const listeners = {
    timeupdate: new Set(),
    pause: new Set(),
    play: new Set(),
    playing: new Set(),
    ended: new Set(),
    seeking: new Set(),
    seeked: new Set(),
    loadedmetadata: new Set(),
    canplay: new Set(),
  };
  let player = null;
  let disposed = false;
  let ready = false;
  let pendingSeekSeconds = null;
  let pendingAutoplay = false;
  let wantMuted = false;
  let wantVolume = 1;
  let lastPaused = true;
  let lastTime = 0;
  let stateTimer = null;
  let errorText = '';

  function emit(name, detail = null) {
    for (const listener of listeners[name] || []) {
      try { listener({ target: shim, ...detail }); } catch { /* Listener error is not fatal. */ }
    }
  }

  function readState() {
    if (!player || !ready || disposed) return;
    let state = -1;
    try { state = player.getPlayerState(); } catch { return; }
    const flags = ytStateToFlags(state);
    const time = Number(player.getCurrentTime()) || 0;
    if (time !== lastTime) {
      lastTime = time;
      emit('timeupdate');
    }
    if (flags.paused !== lastPaused) {
      lastPaused = flags.paused;
      emit(flags.paused ? 'pause' : 'play');
    }
  }

  function startStateTimer() {
    if (stateTimer) return;
    stateTimer = setInterval(readState, 250);
  }

  const shim = {
    isYouTubeShim: true,
    dataset: { itemId },
    get currentSrc() { return `youtube:${itemId}`; },
    // DOM-compatible read surface. Seek/loop/publishStatus read these.
    get currentTime() { if (!player || !ready) return lastTime; try { return Number(player.getCurrentTime()) || 0; } catch { return lastTime; } },
    set currentTime(seconds) {
      if (!player || !ready) { pendingSeekSeconds = Number(seconds) || 0; return; }
      try { player.seekTo(Number(seconds) || 0, true); } catch { /* Not ready. */ }
      emit('seeking');
      setTimeout(() => emit('seeked'), 80);
    },
    get duration() {
      if (!player || !ready) return 0;
      try {
        const seconds = Number(player.getDuration()) || 0;
        // YouTube reports ~0 for a moment after cuing; callers treat NaN/0 as
        // "unknown" already.
        return seconds > 0 ? seconds : NaN;
      } catch { return NaN; }
    },
    get paused() { if (!player || !ready) return true; const state = (() => { try { return player.getPlayerState(); } catch { return -1; } })(); return state === YT_STATE.PAUSED || state === YT_STATE.UNSTARTED || state === YT_STATE.CUED || state === YT_STATE.ENDED; },
    get ended() { if (!player || !ready) return false; try { return player.getPlayerState() === YT_STATE.ENDED; } catch { return false; } },
    get seeking() { return false; },
    get readyState() { return ready ? 4 : 0; },
    get error() { return errorText ? { code: 4 } : null; },
    get muted() { return wantMuted; },
    set muted(value) { wantMuted = Boolean(value); if (player && ready) { try { value ? player.mute() : player.unMute(); } catch { /* Ignore. */ } } },
    get volume() { return wantVolume; },
    set volume(value) { wantVolume = Math.min(1, Math.max(0, Number(value) || 0)); if (player && ready) { try { player.setVolume(wantVolume * 100); } catch { /* Ignore. */ } } },
    get playbackRate() { if (!player || !ready) return 1; try { return Number(player.getPlaybackRate()) || 1; } catch { return 1; } },
    set playbackRate(rate) {
      // The sync loop nudges by ±6% for drift correction; YouTube only accepts
      // discrete rates, so swallow nudges and pass real speed changes through.
      const next = Number(rate) || 1;
      if (next !== 1 && Math.abs(next - 1) <= 0.08) return;
      if (this.playbackRate === next) return;
      if (player && ready) { try { player.setPlaybackRate(next); } catch { /* Ignore. */ } }
    },
    // buffered: a fake TimeRanges reporting loadedFraction ahead of now.
    get buffered() {
      const loaded = (() => { try { return Number(player?.getVideoLoadedFraction()) || 0; } catch { return 0; } })();
      const duration = this.duration;
      const end = Number.isFinite(duration) && duration > 0 ? loaded * duration : 0;
      const time = this.currentTime;
      return {
        length: end > time ? 1 : 0,
        start: () => 0,
        end: () => end,
      };
    },
    get videoWidth() { return 0; },
    get videoHeight() { return 0; },
    get webkitDisplayingFullscreen() { return false; },

    addEventListener(name, fn) { listeners[name]?.add(fn); },
    removeEventListener(name, fn) { listeners[name]?.delete(fn); },
    getAttribute(name) { return name === 'src' ? `youtube:${itemId}` : null; },
    hasAttribute(name) { return name === 'src'; },

    async play() {
      if (!player || !ready) { pendingAutoplay = true; return; }
      try { await player.playVideo(); } catch { /* Autoplay rules; tap gate covers it. */ }
    },
    pause() { pendingAutoplay = false; if (player && ready) { try { player.pauseVideo(); } catch { /* Ignore. */ } } },
    // "Reload source": tear the player down and build it again (retry button).
    load() {
      if (player) { try { player.destroy(); } catch { /* Ignore. */ } player = null; }
      ready = false;
      if (!window.YT?.Player) apiPromise = null;
      this.mount();
    },
    removeAttribute(name) {
      if (name !== 'src') return;
      // Host playback off / source swap: tear the iframe down.
      if (player) { try { player.destroy(); } catch { /* Ignore. */ } player = null; }
      ready = false;
      if (stateTimer) { clearInterval(stateTimer); stateTimer = null; }
    },

    destroy() {
      disposed = true;
      if (stateTimer) { clearInterval(stateTimer); stateTimer = null; }
      if (player) { try { player.destroy(); } catch { /* Ignore. */ } player = null; }
    },

    // Build the iframe. Called by Room once the host div exists.
    mount() {
      if (disposed || player) return;
      void loadIframeApi().then((YT) => {
        if (disposed || player || !hostEl?.isConnected) return;
        if (!YT?.Player) {
          errorText = 'api_load_failed';
          onError?.('api_load_failed');
          return;
        }
        const target = document.createElement('div');
        hostEl.replaceChildren(target);
        errorText = '';
        player = new YT.Player(target, {
          videoId: String(itemId).slice(3),
          host: 'https://www.youtube-nocookie.com',
          playerVars: {
            autoplay: 0,
            controls: 0,
            disablekb: 1,
            fs: 1,
            rel: 0,
            modestbranding: 1,
            playsinline: 1,
            origin: window.location.origin,
          },
          events: {
            onReady: (event) => {
              if (disposed || player !== event.target) return;
              ready = true;
              try { player.setVolume(wantVolume * 100); wantMuted ? player.mute() : player.unMute(); } catch { /* Ignore. */ }
              if (pendingSeekSeconds != null) {
                try { player.seekTo(pendingSeekSeconds, true); } catch { /* Ignore. */ }
                pendingSeekSeconds = null;
              }
              onReady?.();
              startStateTimer();
              if (pendingAutoplay) { pendingAutoplay = false; shim.play(); }
              emit('loadedmetadata');
              emit('canplay');
            },
            onStateChange: (event) => {
              if (disposed || player !== event.target) return;
              const flags = ytStateToFlags(Number(event.data));
              lastPaused = flags.paused;
              if (flags.playing) { emit('playing'); emit('play'); }
              if (flags.paused) emit('pause');
              if (flags.ended) emit('ended');
              onStateChange?.(flags);
            },
            onError: (event) => {
              if (disposed || player !== event.target) return;
              errorText = String(event.data);
              onError?.(Number(event.data));
            },
            onAutoplayBlocked: (event) => {
              if (!disposed && player === event.target) onAutoplayBlocked?.();
            },
          },
        });
      });
    },

    // The adapter surface used by the gesture shield and the tap gate.
    ytErrorText(value) { errorText = String(value || ''); },
  };
  Object.defineProperty(shim, 'host', { value: host, enumerable: false });
  return shim;
}

// Does this item play through the YouTube iframe?
export function isYouTubeItem(item) {
  return parseItemId(item?.id)?.platform === 'youtube';
}
