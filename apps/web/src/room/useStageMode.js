import { useEffect, useRef, useState } from 'react';
import { useStageGesture } from '../stage/useStageGesture.js';
import { useStageLayout } from '../stage/useStageLayout.js';
import { useStageIdle } from '../stage/useStageIdle.js';
import { useStageViewport } from '../stage/useStageViewport.js';
import { useMediaQuery } from '../stage/useMediaQuery.js';
import {
  readRoomShell,
  readStageFill,
  readStageImmersive,
  stageAccent,
} from '../utils/room-url.js';

// Owns stage (theater) shell state, layout/viewport measurement, idle fade,
// vertical swipe & scrub gestures, lookahead poster warming, and shell switch.
export function useStageMode({
  roomId,
  initialShell,
  currentItem,
  queue,
  queueCursor,
  isSoloRoom,
  localRate,
  videoRef,
  mediaSample,
  controlsAwake,
  wakeControls,
  sleepControls,
  toggleControls,
  togglePlay,
  queuePrev,
  queueNext,
  beginSeek,
  endSeek,
  hookApplySeekValue,
  seekingRef,
  drawerOpen,
  moreOpen,
  stageMenuOpen,
  membersOpen,
  bulkOpen,
  confirmation,
  queueManaging,
  autoplayBlocked,
  mediaError,
  setMoreOpen,
  agentConnectedRef,
  recommendPendingRef,
  searchPendingRef,
  defaultRecommendMode,
  requestRecommendation,
  setStatus,
}) {
  const [shellMode, setShellMode] = useState(() => readRoomShell(roomId, initialShell));
  const stage = shellMode === 'stage';
  const accent = stage ? stageAccent(roomId) : undefined;
  const [stageFill, setStageFill] = useState(readStageFill);
  const [stageImmersive, setStageImmersive] = useState(readStageImmersive);
  // Immersive hides the panel column; this brings it back as an overlay.
  const [stagePanelsOpen, setStagePanelsOpen] = useState(false);
  const [queueSheetOpen, setQueueSheetOpen] = useState(false);
  const [captionExpanded, setCaptionExpanded] = useState(false);

  // Stage layout: the picture fills the stage, so the bottom stack has to be
  // measured to keep the video out from under it.
  const [stageEl, setStageEl] = useState(null);
  useStageLayout({ enabled: stage && Boolean(currentItem), stage: stageEl });

  // iOS Safari reports the pre-collapse height for a frame while the address
  // bar shrinks; correct --stage-h from visualViewport instead of trusting it.
  const appRef = useRef(null);
  useStageViewport({ enabled: stage, ref: appRef });
  const stageNarrow = useMediaQuery('(max-width: 1020px)');

  // Stage controls fade while the picture plays; a paused picture, an open
  // panel or an error keeps them up (see stage/useStageIdle.js). Read the
  // media element's own paused flag, not the room payload: a clip that ends or
  // a media key pauses the picture without the room state moving.
  const stagePaused = mediaSample?.paused !== false;
  // Anything that opens a panel or asks the viewer to act keeps the controls
  // up, and hides the centred badge so it never sits on top of that panel.
  const stagePanelOpen = Boolean(
    drawerOpen || moreOpen || stageMenuOpen || membersOpen || bulkOpen
    || confirmation || queueManaging || queueSheetOpen || stagePanelsOpen
    || autoplayBlocked || mediaError
  );
  useStageIdle({
    enabled: stage,
    paused: stagePaused,
    awake: controlsAwake,
    blocked: stagePanelOpen,
    sleep: sleepControls,
  });

  // A paused picture keeps its controls: wake them if playback pauses while
  // they were already hidden (end of a clip, media key, buffering failure).
  // Tapping the picture never hides them while paused — that tap plays.
  useEffect(() => {
    if (stage && stagePaused && !controlsAwake) wakeControls();
  }, [stage, stagePaused, controlsAwake, wakeControls]);

  function toggleStageFill() {
    setStageFill((value) => {
      const next = value === 'cover' ? 'contain' : 'cover';
      try { localStorage.setItem('wt:stage:fill', next); } catch { /* Storage may be blocked. */ }
      return next;
    });
  }

  function toggleStageImmersive() {
    setStageImmersive((value) => {
      const next = !value;
      try { localStorage.setItem('wt:stage:immersive', next ? '1' : '0'); } catch { /* Storage may be blocked. */ }
      if (!next) setStagePanelsOpen(false);
      return next;
    });
  }

  // Esc backs out of the stage's own layers before anything else: the queue
  // sheet, then the immersive panel overlay, then immersive itself.
  useEffect(() => {
    if (!stage) return undefined;
    const onKey = (event) => {
      if (event.key !== 'Escape') return;
      if (queueSheetOpen) { setQueueSheetOpen(false); return; }
      if (stagePanelsOpen) { setStagePanelsOpen(false); return; }
      if (stageImmersive) toggleStageImmersive();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [stage, queueSheetOpen, stagePanelsOpen, stageImmersive]);

  // The sheet and the panel drawer are two different surfaces over the same
  // picture; opening one always closes the other.
  useEffect(() => {
    if (drawerOpen && queueSheetOpen) setQueueSheetOpen(false);
  }, [drawerOpen, queueSheetOpen]);

  // Stage gestures call the same queue/seek functions the buttons do, so the
  // room sync, drift correction and status messages behave identically. The
  // rail element is owned by Player and dragged directly by the hook.
  const stageTrackRef = useRef(null);
  const stageHudRef = useRef(null);
  const stageScrubStartRef = useRef(0);

  useEffect(() => {
    setCaptionExpanded(false);
  }, [currentItem?.id]);

  function switchShell() {
    setMoreOpen(false);
    const next = stage ? 'classic' : 'stage';
    // Remember only an explicit choice; the stage stays the default otherwise.
    try { localStorage.setItem(`wt:room-view:${roomId}`, next); } catch { /* Ignore. */ }
    // Swap the shell in place: the room connection, crypto state and queue all
    // stay alive, and the URL follows so a refresh or a shared link matches.
    setShellMode(next);
    const target = next === 'stage'
      ? `/s/${roomId}${window.location.hash || ''}`
      : `/r/${roomId}?view=classic${window.location.hash || ''}`;
    try { window.history.replaceState(null, '', target); } catch { /* Ignore. */ }
  }

  // Swipes walk the room queue the way a feed does: swiping up pulls the next
  // video in from below, swiping down pulls the previous one back from above.
  // Played items stay in the list, so the walk back is the order the room
  // played in.
  const stageQueuePrev = stage && queueCursor > 0 ? queue[queueCursor - 1] : null;
  const stageQueueNext = stage && queueCursor >= 0 ? queue[queueCursor + 1] || null : null;
  const stageGesture = useStageGesture({
    enabled: stage && !drawerOpen && !moreOpen && !bulkOpen && !confirmation && !queueSheetOpen,
    videoRef,
    trackRef: stageTrackRef,
    canPrev: Boolean(stageQueuePrev),
    canNext: Boolean(stageQueueNext),
    canHoldRate: isSoloRoom,
    baseRate: isSoloRoom ? localRate : 1,
    onGestureStart: wakeControls,
    onPrev: queuePrev,
    onNext: queueNext,
    onHoldRateStart: () => {
      stageHudRef.current?.showRate('2.0× 快进中');
    },
    onHoldRateEnd: () => {
      stageHudRef.current?.hide();
    },
    onScrubStart: () => {
      stageScrubStartRef.current = videoRef.current?.currentTime || 0;
      beginSeek();
    },
    onScrubMove: (value) => {
      seekingRef.current = true;
      hookApplySeekValue(value);
      // The HUD is written straight to the DOM: a scrub fires dozens of moves
      // and none of them may re-render the room.
      stageHudRef.current?.show({
        time: value,
        duration: videoRef.current?.duration || 0,
        delta: value - stageScrubStartRef.current,
      });
    },
    onScrubEnd: (value) => {
      stageHudRef.current?.hide();
      endSeek(value);
    },
    onBlocked: (direction) => {
      if (direction === 'next') {
        // Only a solo room auto-refills: in a shared room a viewer's extra
        // swipe must not silently add videos to everyone's queue.
        if (isSoloRoom && agentConnectedRef.current
          && !recommendPendingRef.current && !searchPendingRef.current) {
          setStatus('已经是最后一条，正在为你补充新视频…');
          requestRecommendation({ origin: 'auto', mode: defaultRecommendMode || 'mixed' });
          return;
        }
        setStatus('已经是队列最后一条');
      } else {
        setStatus('已经是队列第一条');
      }
    },
  });

  // Warm the poster two slots ahead in stage mode so fast back-to-back swipes
  // never flash an empty dark card while the next-next thumbnail downloads.
  const stageLookaheadPoster = stage && queueCursor >= 0 ? (queue[queueCursor + 2]?.poster || '') : '';
  useEffect(() => {
    if (!stageLookaheadPoster) return undefined;
    const timer = window.setTimeout(() => {
      const img = new Image();
      img.referrerPolicy = 'no-referrer';
      img.src = stageLookaheadPoster;
    }, 300);
    return () => window.clearTimeout(timer);
  }, [stageLookaheadPoster]);

  function onVideoClick(event) {
    if (stageGesture.consumeClickSuppression()) return;
    if (event?.target?.closest?.('button, a, input, label, [role="button"], .media-error')) return;
    if (stage) {
      // Two-stage, like MikMok: a hidden control layer only comes back on the
      // first tap; once it is up, tapping the picture plays or pauses.
      if (!controlsAwake) {
        wakeControls();
        return;
      }
      void togglePlay();
      wakeControls();
      return;
    }
    // Clicking the picture is the show/hide gesture for the transport bar.
    // The bar is otherwise always up, so a viewer who wants an unobstructed
    // frame can get one and bring the controls back with the same click.
    // Click alone (no touchstart handler) so a scroll gesture that starts on
    // the picture — which browsers do not turn into a click — leaves the bar
    // alone.
    toggleControls();
  }

  return {
    stage,
    accent,
    stageFill,
    stageImmersive,
    stagePanelsOpen,
    setStagePanelsOpen,
    queueSheetOpen,
    setQueueSheetOpen,
    captionExpanded,
    setCaptionExpanded,
    setStageEl,
    appRef,
    stageTrackRef,
    stageHudRef,
    stageNarrow,
    stagePanelOpen,
    stageQueuePrev,
    stageQueueNext,
    stageGesture,
    toggleStageFill,
    toggleStageImmersive,
    switchShell,
    onVideoClick,
  };
}
