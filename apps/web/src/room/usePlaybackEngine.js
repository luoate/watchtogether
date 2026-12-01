// Video playback engine: player state, refs, and controls.
// Separates playback state (managed here) from room-sync concerns (stay in Room).
// Video event handlers live in Room; hook functions handle the inner logic.

import { useCallback, useRef, useState } from 'react';
import { playbackCorrection, clockIsFresh, NOOP_DRIFT_MS } from '../playback-sync.js';
import { bufferedAhead } from '../room-sync.js';
import { createValueStore } from './position-store.js';

export function usePlaybackEngine({ videoRef }) {

  // ── Hook-owned refs ───────────────────────────────────────────────────────

  const playbackRef = useRef(null);
  const seekingRef = useRef(false);
  const localAnchorRef = useRef({ at: 0, anchorServerMs: 0 });
  const startGraceUntilRef = useRef(0);

  const correctionRef = useRef({});
  const followPendingRef = useRef(false);
  const remoteSeekRef = useRef(null);

  const mediaProgressRef = useRef({ position: 0, at: 0 });
  const debugStatsRef = useRef(null);
  if (!debugStatsRef.current) debugStatsRef.current = createValueStore(null);
  const autoplayBlockedRef = useRef(false);
  const bufferingRef = useRef(false);

  const soundEnabledRef = useRef(false);
  const userMutedRef = useRef(false);

  const futureStartRef = useRef(0);

  // Timestamps of the pause/play calls this app makes itself. Native media
  // controls (iOS fullscreen, lock screen) fire the same events, and the room
  // must only follow the ones the viewer triggered there.
  const selfPauseAtRef = useRef(0);
  const selfPlayAtRef = useRef(0);

  // ── React state ───────────────────────────────────────────────────────────

  const [playback, setPlayback] = useState(null);
  const [autoplayBlocked, setAutoplayBlocked] = useState(false);
  const [isMuted, setIsMuted] = useState(false);
  const [soundPrompt, setSoundPrompt] = useState(false);
  const [controlsAwake, setControlsAwake] = useState(true);
  const [following, setFollowing] = useState(false);
  const [mediaSample, setMediaSample] = useState({ paused: true, seeking: false, advancing: false, drift: Infinity });
  const [loading, setLoading] = useState(false);
  const [buffering, setBuffering] = useState(false);
  const [mediaError, setMediaError] = useState('');
  const [videoAspect, setVideoAspect] = useState(16 / 9);

  // Reflect state into refs so any call site can always read the latest value.
  autoplayBlockedRef.current = autoplayBlocked;

  // ── sampleMedia ────────────────────────────────────────────────────────────
// Updates mediaProgressRef (always) and mediaSample state (only when
// debugVisibleRef && value actually changed) so it can be called on every
// timeupdate without causing unnecessary renders.
function sampleMedia({ serverNow = null, roomPositionMs = null, debugVisibleRef = null, clockRttRef = null } = {}) {
  const video = videoRef.current;
  if (!video) return;
  const now = Date.now();
  const previous = mediaProgressRef.current;
  const advancing = !video.paused && !video.seeking && video.currentTime > previous.position + 0.01;
  mediaProgressRef.current = {
    position: video.currentTime,
    at: advancing && Math.abs(video.currentTime - previous.position) < 2 ? now : previous.at,
  };
  const paused = video.paused;
  const seeking = video.seeking;
  const advancing_ = !paused && now - mediaProgressRef.current.at < 2500 && document.visibilityState === 'visible';
  // Callers that pass no room position (applyPlayback ticks) can't measure
  // drift; they must keep the last measured value instead of wiping it.
  const hasDrift = Boolean(playbackRef.current && serverNow && roomPositionMs);
  const target = hasDrift ? roomPositionMs(playbackRef.current, serverNow()) / 1000 : null;
  const drift = hasDrift ? target - video.currentTime : null;
  // Drift is consumed by localPlaybackState (|drift| > 2.5 means "catching"), so
  // it must be refreshed even when the debug panel is closed. Only re-render
  // when the boolean that state reads flips; a watching debugger gets the live
  // value.
  const debugWatching = !debugVisibleRef || debugVisibleRef.current;
  setMediaSample((prev) => {
    const driftChanged = hasDrift && (debugWatching
      ? Math.abs(prev.drift - drift) > 0.05
      : (Math.abs(prev.drift) > 2.5) !== (Math.abs(drift) > 2.5));
    if (prev.paused === paused && prev.seeking === seeking
      && prev.advancing === advancing_ && !driftChanged) return prev;
    return { paused, seeking, advancing: advancing_, drift: hasDrift ? drift : prev.drift };
  });
  // The debug panel renders these numbers; keep them out of React state so only
  // the player subtree updates, and only while the panel is open.
  if (debugWatching && hasDrift) {
    debugStatsRef.current.set({
      drift,
      target,
      current: video.currentTime,
      buffered: bufferedAhead(video),
      readyState: video.readyState,
      rate: video.playbackRate,
      rtt: clockRttRef?.current ?? 0,
      buffering: bufferingRef.current,
    });
  }
}

  async function playVideo({ userGesture = false, localPlaybackEnabledRef, setStatusRef }) {
    if (!localPlaybackEnabledRef.current) return false;
    const video = videoRef.current;
    if (!video) return false;
    if (video.ended && !userGesture) return false;
    if (userGesture) {
      if (!userMutedRef.current) {
        video.muted = false;
        soundEnabledRef.current = true;
      }
    } else if (soundEnabledRef.current && video.muted && !userMutedRef.current) {
      video.muted = false;
    }
    try {
      selfPlayAtRef.current = Date.now();
      await video.play();
      setIsMuted(video.muted);
      if (video.muted) {
        setAutoplayBlocked(false);
        setSoundPrompt(!userMutedRef.current);
        if (!userMutedRef.current) soundEnabledRef.current = false;
      } else {
        setAutoplayBlocked(false);
        setSoundPrompt(false);
        soundEnabledRef.current = true;
      }
      return true;
    } catch (error) {
      if (error?.name === 'AbortError') return false;
      if (userGesture) {
        setAutoplayBlocked(true);
        setSoundPrompt(false);
        setStatusRef?.('浏览器仍然阻止了播放，请再点一次画面');
        return false;
      }
      if (error?.name === 'NotAllowedError' && !video.muted) {
        try {
          video.muted = true;
          userMutedRef.current = false;
          await video.play();
          setIsMuted(true);
          setAutoplayBlocked(false);
          setSoundPrompt(true);
          setStatusRef?.('已静音播放，点画面开启声音');
          return true;
        } catch (mutedError) {
          if (mutedError?.name === 'AbortError') return false;
          setAutoplayBlocked(true);
          setSoundPrompt(false);
          setStatusRef?.('浏览器阻止了自动播放，请点一下画面开始');
          return false;
        }
      }
      setStatusRef?.(`播放失败：${error?.message || '未知错误'}`);
      return false;
    }
  }

  // applyPlayback: accepts all deps as explicit params so the hook doesn't import
  // App.jsx internals but still closes over playback/seeking/buffering refs.
  // App.jsx passes its own refs here at each call site.
  function applyPlayback(next, { sampled = false, force = false, pauseAlign = false } = {},
    { serverNow, clockSampleAtRef, setClockState, currentItemRef,
      localPlaybackEnabledRef, soloRoomRef, replayingRef, roomClosedRef, socketRef } = {}
  ) {
    if (replayingRef.current || !localPlaybackEnabledRef.current) return false;
    if (force) remoteSeekRef.current = next;
    if (soloRoomRef.current) {
      const video = videoRef.current;
      if (!video || !next || video.dataset.itemId !== next.itemId) return false;
      if (next.paused) { if (!video.paused) { selfPauseAtRef.current = Date.now(); video.pause(); } }
      else if (video.paused && !video.ended && !autoplayBlockedRef.current) {
        void playVideo({ localPlaybackEnabledRef });
      }
      return true;
    }
    const video = videoRef.current;
    if (!video || !next || next.itemId !== currentItemRef.current?.id) return false;
    if (video.dataset.itemId !== next.itemId) return false;
    if (!next.paused && next.anchorServerMs > serverNow()) {
      selfPauseAtRef.current = Date.now();
      video.pause();
      clearTimeout(futureStartRef.current);
      futureStartRef.current = setTimeout(() => {
        if (playbackRef.current === next && !roomClosedRef.current) {
          applyPlayback(next, { force }, { serverNow, clockSampleAtRef, setClockState, currentItemRef, localPlaybackEnabledRef, soloRoomRef, replayingRef, roomClosedRef, socketRef });
        }
      }, Math.min(2000, Math.max(0, next.anchorServerMs - serverNow())));
      return false;
    }
    if (next.paused && !video.paused) { selfPauseAtRef.current = Date.now(); video.pause(); }
    const now = Date.now();
    const fresh = clockIsFresh(clockSampleAtRef?.current ?? 0, now) && socketRef?.current?.connected;
    if (!fresh) setClockState('stale');
    const decision = playbackCorrection({
      playback: next,
      now: serverNow(),
      currentTime: video.currentTime,
      duration: video.duration,
      ready: video.readyState >= (next.paused ? 1 : 3),
      blocked: seekingRef.current || video.seeking || bufferingRef.current,
      supportsRateNudge: !video.isYouTubeShim && !video.isEmbeddedShim,
      clockFresh: fresh,
      sampled,
      force: remoteSeekRef.current === next || followPendingRef.current,
      ended: video.ended,
      graceUntil: startGraceUntilRef.current,
      pauseAlign,
    }, correctionRef.current);
    correctionRef.current = decision.state;
    try {
      video.playbackRate = decision.rate;
      if (decision.action === 'seek') {
        video.currentTime = decision.target;
        remoteSeekRef.current = null;
      }
      if (decision.action === 'seek' || Math.abs(decision.delta) <= NOOP_DRIFT_MS / 1000) {
        followPendingRef.current = false;
      }
    } catch { /* Retry on next ready/tick. */ }
    if (next.paused) {
      setAutoplayBlocked(false);
      setSoundPrompt(false);
    } else if (video.paused && !video.ended && !autoplayBlockedRef.current && !seekingRef.current) {
      void playVideo({ localPlaybackEnabledRef });
    }
    sampleMedia({ serverNow, roomPositionMs: null });
    return decision.action === 'seek' || (fresh && Math.abs(decision.delta) <= NOOP_DRIFT_MS / 1000);
  }

  // ── Controls: wake / toggle ───────────────────────────────────────────────

  // The transport stays up until the viewer hides it by tapping the picture.
  // No idle timer here: the stage shell owns its own idle timer
  // (stage/useStageIdle.js) and calls sleepControls when it fires.
  const wakeControls = useCallback(() => {
    setControlsAwake(true);
  }, []);

  const sleepControls = useCallback(() => {
    setControlsAwake(false);
  }, []);

  const toggleControls = useCallback(() => {
    setControlsAwake((awake) => !awake);
  }, []);

  // ── Expose ───────────────────────────────────────────────────────────────

  return {
    // Refs
    playbackRef,
    seekingRef,
    localAnchorRef,
    startGraceUntilRef,
    correctionRef,
    followPendingRef,
    mediaProgressRef,
    bufferingRef,
    debugStatsRef,
    autoplayBlockedRef,
    soundEnabledRef,
    userMutedRef,
    futureStartRef,
    selfPauseAtRef,
    selfPlayAtRef,

    // React state
    playback,
    setPlayback,
    autoplayBlocked,
    isMuted,
    soundPrompt,
    controlsAwake,
    following,
    setFollowing,
    mediaSample,
    loading,
    buffering,
    mediaError,
    setMediaError,
    videoAspect,
    setVideoAspect,

    // Setters
    setLoading,
    setBuffering,
    setAutoplayBlocked,
    setSoundPrompt,
    setIsMuted,

    // Core logic
    sampleMedia,
    playVideo,
    applyPlayback,

    // Controls
    wakeControls,
    sleepControls,
    toggleControls,
  };
}
