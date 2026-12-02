import { useEffect, useRef, useState } from 'react';
import { MSG, randomId } from '@wt/shared';
import { roomPositionMs } from '../playback-clock.js';
import { qualityIndex } from './quality.js';
import { hasBilibiliMedia } from './bilibili-media.js';

// Variants are ordered from highest to lowest bitrate. Starting at the
// preferred one, visit each fallback once before asking for fresh links.
export function nextVariantIndex(index, count, preferred) {
  if (count < 2) return -1;
  const next = (index + 1) % count;
  return next === preferred ? -1 : next;
}

// Owns player media controls (play/pause, mute/volume, seek ±N, quality,
// local rate, fullscreen/theater, native iOS fullscreen, host playback toggle,
// metadata/error/retry/reresolve handling, and screen wake lock).
export function usePlayerControls({
  role,
  isSoloRoom,
  soloRoomRef,
  socketRef,
  joined,
  currentItem,
  currentItemRef,
  videoRef,
  playerRef,
  playback,
  playbackRef,
  seekingRef,
  bufferingRef,
  followPendingRef,
  soundEnabledRef,
  hookUserMutedRef,
  selfPauseAtRef,
  selfPlayAtRef,
  agentConnectedRef,
  following,
  setFollowing,
  setLoading,
  setBuffering,
  setMediaError,
  setVideoAspect,
  setAutoplayBlocked,
  setSoundPrompt,
  setIsMuted,
  playVideo,
  applyPlayback,
  wakeControls,
  pingClock,
  serverNow,
  broadcastPlayback,
  sendSeek,
  sendEvent,
  setStatus,
  setDrawerOpen,
  setMoreOpen,
}) {
  const [hostPlayback, setHostPlayback] = useState(() => localStorage.getItem('wt:hostPlayback') !== 'off');
  const localPlaybackEnabled = role !== 'host' || hostPlayback;
  const localPlaybackEnabledRef = useRef(localPlaybackEnabled);
  localPlaybackEnabledRef.current = localPlaybackEnabled;

  const [variantIndex, setVariantIndex] = useState(0);
  const [mediaRetry, setMediaRetry] = useState(0);
  const [duration, setDuration] = useState(0);
  const [debugVisible, setDebugVisible] = useState(
    () => new URLSearchParams(window.location.search).has('debug'),
  );
  const debugVisibleRef = useRef(debugVisible);
  debugVisibleRef.current = debugVisible;

  const [qualityPref, setQualityPref] = useState(
    () => (localStorage.getItem('wt:quality') === 'data' ? 'data' : 'auto'),
  );
  // Local playback speed. Only meaningful in a solo room: a shared room's
  // sync loop would fight a faster rate by nudging it back toward the
  // room's position. Player renders the same rate list.
  const [localRate, setLocalRate] = useState(() => {
    const saved = Number(localStorage.getItem('wt:rate'));
    return [0.75, 1.25, 1.5, 2].includes(saved) ? saved : 1;
  });
  const [volume, setVolume] = useState(() => {
    const raw = localStorage.getItem('wt:volume');
    if (raw === null) return 1;
    const saved = Number(raw);
    return Number.isFinite(saved) ? Math.min(1, Math.max(0, saved)) : 1;
  });
  const [userMuted, setUserMuted] = useState(() => localStorage.getItem('wt:muted') === '1');
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [theater, setTheater] = useState(false);

  // Item IDs the current session already auto-re-resolved once. A fresh AGENT_FETCH
  // for the same id would return the same dead post again, so the error panel must
  // win on the second failure.
  const reresolveRef = useRef(new Set());
  const qualityResumeRef = useRef(null);

  function preferredVariantIndex(item) {
    return Math.max(0, qualityIndex(item?.variants, qualityPref));
  }

  useEffect(() => {
    function onChange() {
      setIsFullscreen(Boolean(document.fullscreenElement || document.webkitFullscreenElement));
    }
    document.addEventListener('fullscreenchange', onChange);
    document.addEventListener('webkitfullscreenchange', onChange);
    return () => {
      document.removeEventListener('fullscreenchange', onChange);
      document.removeEventListener('webkitfullscreenchange', onChange);
    };
  }, []);

  useEffect(() => {
    if (!theater) return undefined;
    const previous = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = previous;
    };
  }, [theater]);

  // Keep the display awake only while a video is actively playing. Browsers
  // release wake locks when the page is hidden; reacquire when it becomes
  // visible again and keep the room socket's own reconnection as a fallback.
  useEffect(() => {
    if (!joined || playback?.paused !== false || !navigator.wakeLock?.request) return undefined;
    let disposed = false;
    let lock = null;
    let retryTimer = null;
    const release = () => {
      const active = lock;
      lock = null;
      if (active && !active.released) void active.release().catch(() => {});
    };
    const acquire = async () => {
      if (disposed || document.visibilityState !== 'visible' || lock) return;
      try {
        const next = await navigator.wakeLock.request('screen');
        if (disposed || document.visibilityState !== 'visible') {
          void next.release().catch(() => {});
          return;
        }
        lock = next;
        next.addEventListener('release', () => {
          if (lock === next) lock = null;
          if (!disposed && document.visibilityState === 'visible') {
            retryTimer = setTimeout(acquire, 1000);
          }
        }, { once: true });
      } catch {
        // Unsupported or denied wake locks must not interrupt playback.
      }
    };
    const onVisibility = () => {
      if (document.visibilityState === 'visible') void acquire();
      else release();
    };
    void acquire();
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      disposed = true;
      clearTimeout(retryTimer);
      document.removeEventListener('visibilitychange', onVisibility);
      release();
    };
  }, [joined, playback?.paused]);

  useEffect(() => {
    hookUserMutedRef.current = userMuted;
    const video = videoRef.current;
    if (!video || !localPlaybackEnabledRef.current) return;
    video.volume = volume;
    if (userMuted) {
      video.muted = true;
      setIsMuted(true);
    }
  }, [volume, userMuted, localPlaybackEnabled, currentItem?.id, videoRef, hookUserMutedRef, setIsMuted]);

  // A rate chosen before the current media loaded must survive every new
  // source, so reapply it whenever the saved preference or the solo flag
  // changes; the shared-room sync loop owns playbackRate elsewhere.
  useEffect(() => {
    const video = videoRef.current;
    if (!video || !soloRoomRef.current || !localPlaybackEnabledRef.current) return;
    try { video.playbackRate = localRate; } catch { /* Not ready yet. */ }
  }, [localRate, videoRef, soloRoomRef]);

  useEffect(() => {
    if (!localPlaybackEnabled) {
      setAutoplayBlocked(false);
      setSoundPrompt(false);
      setMediaError('');
    }
  }, [localPlaybackEnabled, setAutoplayBlocked, setSoundPrompt, setMediaError]);

  useEffect(() => {
    if (!mediaRetry) return;
    videoRef.current?.load();
  }, [mediaRetry, videoRef]);

  async function resumeFromGesture() {
    const video = videoRef.current;
    if (!video) return;
    const wasMuted = video.muted;
    hookUserMutedRef.current = false;
    setUserMuted(false);
    localStorage.setItem('wt:muted', '0');
    const ok = await playVideo({ userGesture: true, localPlaybackEnabledRef, setStatusRef: setStatus });
    if (!ok) return;
    setStatus(wasMuted ? '声音已开启' : isSoloRoom ? '已开始播放' : '已开始播放，正在同步');
    if (playbackRef.current?.paused) broadcastPlayback({ paused: false });
  }

  async function followRoom() {
    if (following || seekingRef.current) return;
    setFollowing(true);
    const item = currentItemRef.current;
    try {
      const fresh = await pingClock();
      if (!fresh || item !== currentItemRef.current) { setStatus('暂时无法校准时钟，请稍后重试'); return; }
      followPendingRef.current = true;
      const applied = applyPlayback(playbackRef.current, { force: true });
      setStatus(applied ? '已跟上房间进度' : '等待媒体就绪后自动跟进');
    } finally { setFollowing(false); }
  }

  async function togglePlay() {
    if (!socketRef.current?.connected) { setStatus('正在重连，恢复后可以控制播放'); return; }
    // Keyboard transport shortcuts fire when the bar is hidden; an action with
    // no visible effect reads as broken, so bring the bar back with it.
    wakeControls();
    if (!localPlaybackEnabledRef.current) {
      if (playbackRef.current) broadcastPlayback({ paused: !playbackRef.current.paused });
      return;
    }
    const video = videoRef.current;
    if (!video || !playbackRef.current) return;
    const nextPaused = !video.paused;
    if (nextPaused) {
      selfPauseAtRef.current = Date.now();
      video.pause();
      setStatus('已暂停');
    } else {
      const ok = await playVideo({ userGesture: true, localPlaybackEnabledRef, setStatusRef: setStatus });
      if (!ok) return;
      setStatus(isSoloRoom ? '正在播放' : '正在同步播放');
    }
    broadcastPlayback({ paused: nextPaused });
  }

  // Native media controls (iOS video fullscreen, the lock screen) pause and
  // resume the element directly, bypassing togglePlay. Without these the room
  // keeps the old state and the next correction tick undoes the change.
  function handleMediaPause() {
    const video = videoRef.current;
    if (!video) return;
    if (Date.now() - selfPauseAtRef.current < 1200) return;
    if (!localPlaybackEnabledRef.current) return;
    // Reaching the end of the media fires pause before ended, with ended
    // already true; that is the queue's business, not a viewer pausing.
    if (video.ended) return;
    // A source swap (next item, queue cleared, host playback off) also pauses.
    if (!video.getAttribute('src') || video.readyState === 0) return;
    // A backgrounded tab pauses by itself; that must not pause the room.
    if (document.visibilityState !== 'visible' && !video.webkitDisplayingFullscreen) return;
    const current = playbackRef.current;
    if (!current || current.paused) return;
    if (video.dataset.itemId !== currentItemRef.current?.id) return;
    broadcastPlayback({ paused: true });
    setStatus('已暂停');
  }

  function handleMediaPlay() {
    const video = videoRef.current;
    if (!video) return;
    if (Date.now() - selfPlayAtRef.current < 1200) return;
    if (!localPlaybackEnabledRef.current) return;
    if (!video.getAttribute('src') || video.readyState === 0) return;
    if (document.visibilityState !== 'visible' && !video.webkitDisplayingFullscreen) return;
    const current = playbackRef.current;
    if (!current || !current.paused) return;
    if (video.dataset.itemId !== currentItemRef.current?.id) return;
    broadcastPlayback({ paused: false });
    setStatus('正在同步播放');
  }

  function toggleMute() {
    const video = videoRef.current;
    if (!video) return;
    if (video.muted) {
      if (video.volume === 0) {
        const nextVol = volume > 0 ? volume : 0.5;
        video.volume = nextVol;
        setVolume(nextVol);
        localStorage.setItem('wt:volume', String(nextVol));
      }
      video.muted = false;
      soundEnabledRef.current = true;
      hookUserMutedRef.current = false;
      setUserMuted(false);
      localStorage.setItem('wt:muted', '0');
      setSoundPrompt(false);
      setIsMuted(false);
      setStatus('声音已开启');
      if (playbackRef.current?.paused === false) {
        void video.play().catch(() => {});
      }
    } else {
      video.muted = true;
      soundEnabledRef.current = false;
      hookUserMutedRef.current = true;
      setUserMuted(true);
      localStorage.setItem('wt:muted', '1');
      setSoundPrompt(false);
      setIsMuted(true);
      setStatus('已静音');
    }
  }

  function changeVolume(next) {
    const clamped = Number.isFinite(next) ? Math.min(1, Math.max(0, next)) : 1;
    setVolume(clamped);
    localStorage.setItem('wt:volume', String(clamped));
    const video = videoRef.current;
    if (!video) return;
    video.volume = clamped;
    if (clamped > 0 && video.muted) {
      video.muted = false;
      soundEnabledRef.current = true;
      hookUserMutedRef.current = false;
      setUserMuted(false);
      localStorage.setItem('wt:muted', '0');
      setSoundPrompt(false);
      setIsMuted(false);
    } else if (clamped === 0 && !video.muted) {
      video.muted = true;
      soundEnabledRef.current = false;
      hookUserMutedRef.current = true;
      setUserMuted(true);
      localStorage.setItem('wt:muted', '1');
      setSoundPrompt(false);
      setIsMuted(true);
    }
  }

  // Skip ±10 s using the same shared-position path as the slider, so the other
  // devices follow immediately. The local element seeks first for instant
  // feedback; the sync loop then trims any remaining difference.
  function currentPosition() {
    const current = playbackRef.current;
    const video = videoRef.current;
    return video && localPlaybackEnabledRef.current && video.dataset.itemId === current?.itemId && video.readyState >= 1
      ? video.currentTime : roomPositionMs(current, serverNow()) / 1000;
  }

  function seekBy(seconds) {
    seekTo(currentPosition() + seconds);
  }

  function seekTo(seconds) {
    if (!socketRef.current?.connected) { setStatus('正在重连，恢复后可以控制播放'); return; }
    if (!Number.isFinite(seconds) || !playbackRef.current) return;
    const video = videoRef.current;
    const local = video && localPlaybackEnabledRef.current && video.dataset.itemId === playbackRef.current.itemId;
    const knownDuration = local && Number.isFinite(video.duration) && video.duration > 0
      ? video.duration
      : duration;
    const limit = knownDuration > 0 ? knownDuration - 0.1 : Infinity;
    const target = Math.min(Math.max(0, seconds), Math.max(0, limit));
    if (local) {
      try {
        video.currentTime = target;
      } catch {
        // Metadata may still be loading.
      }
    }
    sendSeek(target);
    wakeControls();
  }

  function chooseQuality(next) {
    setQualityPref(next);
    localStorage.setItem('wt:quality', next);
    const item = currentItemRef.current;
    if (item?.variants?.length) {
      const index = qualityIndex(item.variants, next);
      const video = videoRef.current;
      if (index !== variantIndex && soloRoomRef.current && video?.dataset.itemId === item.id) {
        qualityResumeRef.current = { playback: playbackRef.current, time: video.currentTime };
      }
      setVariantIndex(index);
      setMediaError('');
      setStatus(next === 'data' ? '已切换到流畅画质' : '已切换到优先高清（最高 1080p）');
    }
    setMoreOpen(false);
  }

  function chooseLocalRate(rate) {
    setLocalRate(rate);
    localStorage.setItem('wt:rate', String(rate));
    const video = videoRef.current;
    if (video && soloRoomRef.current && localPlaybackEnabledRef.current) {
      try {
        video.playbackRate = rate;
      } catch {
        // Media not ready yet; the load effect reapplies it.
      }
    }
    setStatus(rate === 1 ? '已恢复原速播放' : `已切换到 ${rate} 倍速`);
    setMoreOpen(false);
  }

  function toggleFullscreen() {
    const player = playerRef.current;
    const doc = document;
    // The drawer and menus would otherwise float above the fullscreen layer.
    setDrawerOpen(false);
    setMoreOpen(false);
    const active = doc.fullscreenElement || doc.webkitFullscreenElement;
    if (active) {
      const exit = doc.exitFullscreen || doc.webkitExitFullscreen;
      try {
        const result = exit?.call(doc);
        if (result?.catch) result.catch(() => {});
      } catch {
        // Ignore; the fullscreenchange listener will settle the state.
      }
      setTheater(false);
      return;
    }
    if (theater) {
      setTheater(false);
      return;
    }
    const request = player?.requestFullscreen || player?.webkitRequestFullscreen;
    if (request) {
      try {
        const result = request.call(player, { navigationUI: 'hide' });
        if (result?.catch) result.catch(() => setTheater(true));
        return;
      } catch {
        // Fall through to the CSS overlay, used by iOS Safari.
      }
    }
    setTheater(true);
  }

  // Native video fullscreen, the iOS path: the element goes system-fullscreen
  // and iOS offers the floating picture-in-picture window when the user
  // switches away. Shown only where the Element fullscreen API is missing
  // (iPhone Safari); everywhere else the fullscreen button already covers it.
  function toggleNativeVideoFullscreen() {
    const video = videoRef.current;
    setDrawerOpen(false);
    setMoreOpen(false);
    if (video?.webkitDisplayingFullscreen) {
      try { video.webkitExitFullscreen?.(); } catch { /* Ignore. */ }
      return;
    }
    if (typeof video?.webkitEnterFullscreen === 'function') {
      try {
        video.webkitEnterFullscreen();
        return;
      } catch {
        setStatus('此浏览器无法进入系统全屏，试试「隐藏界面」按钮');
      }
    } else {
      setStatus('此浏览器已支持页面全屏，请使用全屏按钮');
    }
  }

  const nativeVideoFullscreenOnly = typeof document !== 'undefined'
    && !(document.fullscreenEnabled || document.webkitFullscreenEnabled)
    && typeof videoRef.current?.webkitEnterFullscreen === 'function';

  function onLoadedMetadata(event) {
    const video = videoRef.current;
    if (!video) return;
    if (event?.currentTarget !== video || video.dataset.itemId !== currentItemRef.current?.id) return;
    if (video.videoWidth > 0 && video.videoHeight > 0) {
      setVideoAspect(Math.min(3, Math.max(0.33, video.videoWidth / video.videoHeight)));
    }
    setDuration(Number.isFinite(video.duration) ? video.duration : 0);
    video.volume = volume;
    if (userMuted) {
      hookUserMutedRef.current = true;
      video.muted = true;
      setIsMuted(true);
    }
    if (soloRoomRef.current) {
      try { video.playbackRate = localRate; } catch { /* Not ready yet. */ }
    }
    // Shared rooms: land on the room's live position before the first frame
    // moves. This is the one moment a seek is invisible — the picture has not
    // started yet — so a late joiner or a slow follower never flashes 0:00 or
    // starts a second behind.
    const resume = qualityResumeRef.current;
    qualityResumeRef.current = null;
    if (!seekingRef.current && playbackRef.current) {
      const target = soloRoomRef.current
        ? (resume?.playback === playbackRef.current ? resume.time : playbackRef.current.positionMs / 1000)
        : roomPositionMs(playbackRef.current, serverNow()) / 1000;
      const limit = Number.isFinite(video.duration) && video.duration > 0
        ? Math.max(0, video.duration - 0.1) : target;
      const aligned = Math.min(target, limit);
      if (Number.isFinite(aligned) && aligned > 0.35
        && Math.abs(video.currentTime - aligned) > 0.35) {
        try { video.currentTime = aligned; } catch { /* Not seekable yet. */ }
      }
    }
    if (!seekingRef.current) applyPlayback(playbackRef.current);
  }

  // Auto re-resolve: after every variant of the current item failed, ask the
  // computer's extension for fresh CDN URLs via the normal AGENT_FETCH path.
  // At most ONE automatic attempt per item per room session — a second failure
  // means the post itself is really gone (deleted, sensitive, account gone),
  // and no amount of resolving brings it back, so the error panel stays up.
  function requestReresolve() {
    const item = currentItemRef.current;
    if (!item?.id || reresolveRef.current.has(item.id)) return;
    if (!agentConnectedRef.current) {
      setStatus('直链可能已过期：电脑端在线时点重试会自动重新解析');
      return;
    }
    reresolveRef.current.add(item.id);
    sendEvent({
      type: MSG.AGENT_FETCH,
      requestId: randomId('r-'),
      tweetId: item.id,
      mode: 'replace',
    });
    setStatus('所有清晰度都失败，正在请电脑端重新解析新直链…');
  }

  function onVideoError() {
    // Swapping src fires abort/emptied events; only a real MediaError should
    // advance the variant or cover the player.
    if (!videoRef.current?.error) return;
    setMediaError('');
    setLoading(false);
    const variants = currentItem?.variants || [];
    const next = nextVariantIndex(variantIndex, variants.length, preferredVariantIndex(currentItem));
    if (next >= 0) {
      setVariantIndex(next);
      setStatus('当前清晰度不可用，正在尝试其他画质');
      return;
    }
    const code = Number(videoRef.current?.error?.code) || 0;
    const reason = {
      1: '播放被中止',
      2: '网络错误，视频没有下载完成',
      3: '视频解码失败',
      4: '地址无法访问，或视频格式不受当前浏览器支持',
    }[code] || '未知媒体错误';
    setMediaError(`${reason}（MediaError ${code || '—'}）`);
    if (hasBilibiliMedia(currentItem)) {
      bufferingRef.current = false;
      setBuffering(false);
      setStatus('授权视频源无法播放，请检查媒体服务器或在房间内重试');
      return;
    }
    setStatus('所有清晰度都播放失败：直链可能过期，或手机网络无法访问 video.twimg.com');
    requestReresolve();
  }

  function retryVideo() {
    setMediaError('');
    setLoading(true);
    setBuffering(true);
    bufferingRef.current = true;
    setVariantIndex(preferredVariantIndex(currentItemRef.current));
    setMediaRetry((count) => count + 1);
    // The user forcing a retry clears the auto re-resolve guard: maybe the
    // extension was offline during the last attempt, or the link works now.
    reresolveRef.current.delete(currentItemRef.current?.id || '');
    setStatus('正在重新加载视频');
  }

  function changeHostPlayback(enabled) {
    // Release the local media source without emitting a shared playback event.
    if (!enabled && videoRef.current) {
      videoRef.current.pause();
      videoRef.current.removeAttribute('src');
      videoRef.current.load();
    }
    localPlaybackEnabledRef.current = enabled;
    setHostPlayback(enabled);
    localStorage.setItem('wt:hostPlayback', enabled ? 'on' : 'off');
    setAutoplayBlocked(false);
    setSoundPrompt(false);
    setMediaError('');
    setStatus(enabled
      ? (isSoloRoom ? '本机播放已开启' : '本机播放已开启，将跟随房间进度')
      : (isSoloRoom ? '本机已停止播放' : '本机不播放视频，其他设备继续同步'));
  }

  return {
    hostPlayback,
    localPlaybackEnabled,
    localPlaybackEnabledRef,
    variantIndex,
    setVariantIndex,
    duration,
    setDuration,
    debugVisible,
    setDebugVisible,
    debugVisibleRef,
    qualityPref,
    localRate,
    volume,
    isFullscreen,
    setIsFullscreen,
    theater,
    setTheater,
    nativeVideoFullscreenOnly,
    preferredVariantIndex,
    resumeFromGesture,
    followRoom,
    togglePlay,
    handleMediaPause,
    handleMediaPlay,
    toggleMute,
    changeVolume,
    seekBy,
    seekTo,
    currentPosition,
    chooseQuality,
    chooseLocalRate,
    toggleFullscreen,
    toggleNativeVideoFullscreen,
    onLoadedMetadata,
    onVideoError,
    retryVideo,
    changeHostPlayback,
  };
}
