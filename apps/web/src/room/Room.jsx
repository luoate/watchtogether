import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { MSG, ROOM_CAPACITY, followKey, randomId } from '@wt/shared';
import { usePrefetch } from './usePrefetch.js';
import { useSeek, createSeekRefs } from './useSeek.js';
import StageHud from '../stage/StageHud.jsx';
import { useQueue } from './useQueue.js';
import { usePlaybackEngine } from './usePlaybackEngine.js';
import { useRecommendation } from './useRecommendation.js';
import { useDiscovery } from './useDiscovery.js';
import { useFollows } from './useFollows.js';
import { useRoomLifecycle } from './useRoomLifecycle.js';
import { useRoomClock } from './useRoomClock.js';
import { useRoomKeyboard } from './useRoomKeyboard.js';
import { useRoomBootstrap } from './useRoomBootstrap.js';
import { useRoomCollections } from './useRoomCollections.js';
import { useRoomPlatform } from './useRoomPlatform.js';
import { useQueueActions } from './useQueueActions.js';
import { usePlayerControls } from './usePlayerControls.js';
import { useFeedPanel } from '../stage/useFeedPanel.js';
import { useStageMode } from './useStageMode.js';
import { createValueStore } from './position-store.js';
import { createEnvelopeLog } from './envelope-log.js';
import { useEvent } from './useEvent.js';
import { dispatchRoomEvent } from './handlers.js';
import { sitePlayer, SITE_NAMES } from '@wt/shared';
import AuthorAction from './components/AuthorAction.jsx';
import { createSiteShim } from './site-player.js';
import { createYouTubeShim, isYouTubeItem } from './media-shim.js';
import { RoomDialog } from '../RoomDialog.jsx';
import Player from './components/Player.jsx';
import MobileTabs from './components/MobileTabs.jsx';
import QueuePanel, { TopicStrip } from './components/QueuePanel.jsx';
import RoomGate from './components/RoomGate.jsx';
import RoomDialogs from './components/RoomDialogs.jsx';
import RoomTopbar from './components/RoomTopbar.jsx';
import RoomSideDrawer from './components/RoomSideDrawer.jsx';
import StageQueueSheet from './components/StageQueueSheet.jsx';
import { useStatus } from './useStatus.js';
import { SERVER_URL } from '../config.js';
import { getOrCreate } from '../utils/room-url.js';
import { FloatingToast } from '../components/Chrome.jsx';
import { Icon } from '../icons.jsx';
import { autoFeedKey, trimPlayed } from '../queue.js';
import { loadUserSeen } from '../seen.js';
import { roomPositionMs } from '../playback-clock.js';
import { clockIsFresh, START_GRACE_MS } from '../playback-sync.js';
import { createIntentClock, createRoomState, acceptIntent, eligiblePeers, eventFields } from '../room-sync.js';
import {
  peerWatchInfo,
  localPlaybackLabel,
  localPlaybackState,
  roomStateInfo,
  syncStateInfo,
} from '../sync-state.js';
import { useTheme } from '../theme.js';

export default function Room({ roomId, account, onLogout, shell = '' }) {
  const user = account.user;
  // The preset computer account is the resolver; every other account watches.
  const role = user.isComputer ? 'host' : 'viewer';
  const name = user.displayName;

  const [joined, setJoined] = useState(false);
  const [joinConnecting, setJoinConnecting] = useState(false);
  const [roomState, setRoomState] = useState('idle');
  const [roomClosed, setRoomClosed] = useState(false);
  const [participants, setParticipants] = useState([]);
  const [agentConnected, setAgentConnected] = useState(false);
  const [decryptFailures, setDecryptFailures] = useState(0);
  const [theme, toggleTheme] = useTheme();
  const { statusMessage: toastMessage, setStatus } = useStatus();

  const [inviteOpen, setInviteOpen] = useState(false);
  const [inviteBusy, setInviteBusy] = useState(false);
  const [inviteError, setInviteError] = useState('');
  const [searchResults, setSearchResults] = useState([]);
  const [chat, setChat] = useState([]);
  const [moreOpen, setMoreOpen] = useState(false);
  const [stageMenuOpen, setStageMenuOpen] = useState(false);
  const [sideTab, setSideTab] = useState('discover');
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [membersOpen, setMembersOpen] = useState(false);
  const [seenRevision, setSeenRevision] = useState(0);
  const [currentItem, setCurrentItem] = useState(null);
  const [peerStatusTick, setPeerStatusTick] = useState(0);
  const [waitingForPeers, setWaitingForPeers] = useState(false);

  // The relay log can hold 500 envelopes; keeping it out of React state means a
  // message no longer copies that array or re-renders the room to show it.
  const envelopeLogRef = useRef(null);
  if (!envelopeLogRef.current) envelopeLogRef.current = createEnvelopeLog();

  // Position lives outside React state: the video's own events write to this
  // store and only the player subtree subscribes, so the room's JSX tree is
  // not rebuilt on every tick.
  const positionStoreRef = useRef(null);
  if (!positionStoreRef.current) positionStoreRef.current = createValueStore(0);
  const setPositionMs = useCallback((ms) => positionStoreRef.current.set(ms), []);

  const socketRef = useRef(null);
  const joinedRef = useRef(false);
  const membersMenuRef = useRef(null);
  const cipherRef = useRef(null);
  const videoRef = useRef(null);
  // The real <video> element registers here (Player binds its ref to this);
  // videoRef.current points at either this element or the YouTube shim.
  const videoElementRef = useRef(null);
  const playerRef = useRef(null);
  const [infoHidden, setInfoHidden] = useState(() => {
    try { return localStorage.getItem('wt:hide-video-info') === '1'; } catch { return false; }
  });
  const toggleInfo = useCallback(() => setInfoHidden(value => !value), []);
  useEffect(() => {
    try { localStorage.setItem('wt:hide-video-info', infoHidden ? '1' : '0'); } catch { /* Optional preference. */ }
  }, [infoHidden]);
  const currentItemRef = useRef(null);
  const replayingRef = useRef(false);
  // Playback source for discovery + bare-id parsing. Kept in a ref too so
  // non-reactive consumers (useQueueActions closures) read the live value.
  const { platform, setPlatform: selectPlatform } = useRoomPlatform();
  const platformRef = useRef(platform);
  platformRef.current = platform;
  const moreMenuRef = useRef(null);
  const stageMenuRef = useRef(null);
  const seenRef = useRef(new Set());
  const seekRefs = useMemo(createSeekRefs, []);
  const {
    seekValueRef, seekCommittedRef, pointerActiveRef,
    seekFallbackTimerRef, seekKeyDebounceRef,
  } = seekRefs;
  const seekBroadcastTimerRef = useRef(null);
  const initialQueueRoomRef = useRef('');
  const userSeenRef = useRef(null);
  if (!userSeenRef.current) userSeenRef.current = loadUserSeen(user.id, roomId);
  const peerSeenRef = useRef(new Map());
  const watchProgressRef = useRef({ itemId: '', ms: 0, lastAt: 0, lastPosition: 0, done: false });
  const presenceUsersRef = useRef(new Set());
  const agentConnectedRef = useRef(false);
  const roomClosedRef = useRef(false);
  const roleRef = useRef(role);
  const chatListRef = useRef(null);
  const clientIdRef = useRef(getOrCreate('wt:clientId', () => randomId('c-')));
  const sessionIdRef = useRef(getOrCreate('wt:sessionId', () => randomId('s-')));
  const roomSyncRef = useRef(createRoomState());
  const intentClockRef = useRef(null);
  if (!intentClockRef.current) intentClockRef.current = createIntentClock(`${clientIdRef.current}/${sessionIdRef.current}`);
  const peerStatusRef = useRef(new Map());
  const participantsRef = useRef(participants);
  participantsRef.current = participants;
  const recoveryRef = useRef(null);
  const waitRef = useRef(null);
  const completedAdvancesRef = useRef(new Set());
  const expectedSourceRef = useRef('');
  const roomLifecycleRef = useRef(null);
  const settingsRef = useRef({ followsLimit: 100, maxQueueItems: 40 });
  const playerApiRef = useRef(null);

  const {
    queue, queueCursor, queueRef, queueCursorRef,
    autoFeedSuppressedItemRef, commitQueue: hookCommitQueue,
    setQueueCursor, nextItem,
  } = useQueue();

  const {
    roomKey, manualKey, setManualKey, keyReady, keyError,
    roomInfo, roomInfoState, retryRoomInfo,
    ownerToken, setOwnerToken, computerDelivery,
    manageName, setManageName, manageBusy, manageError,
    confirmDestroy, setConfirmDestroy,
    isPublicRoom, isSoloRoom, soloRoomRef,
    useManualKey, renameRoom, destroyRoom, markShared, enableSharing,
  } = useRoomBootstrap({
    roomId,
    account,
    user,
    cipherRef,
    setStatus,
    onRoomClosed: (reason) => roomLifecycleRef.current?.handleRoomClosed(reason),
  });

  // The resolver is a participant on the wire but not a person in the room.
  // Deduplicate the owner's own devices by account, not by tab.
  const people = useMemo(() => {
    const viewers = new Map();
    for (const participant of participants) {
      if (participant.isComputer) continue;
      viewers.set(participant.userId || participant.clientId, participant);
    }
    return [...viewers.values()];
  }, [participants]);
  const queuedIds = useMemo(() => new Set(queue.map((item) => item.id)), [queue]);
  const capacity = isSoloRoom ? 1 : ROOM_CAPACITY;

  const {
    clockState, setClockState, clockSamplesRef, clockSampleAtRef,
    clockPingRef, clockRttRef, serverNow, pingClock, warmClock,
  } = useRoomClock({
    socketRef,
    isPlaying: () => playbackRef.current?.paused === false,
    onClockSample: () => applyPlayback(playbackRef.current),
  });

  const collections = useRoomCollections({
    user,
    accountToken: account.token,
    userSeenRef,
    seenRevision,
    setSeenRevision,
    joined,
    roomClosed,
    agentConnectedRef,
    currentItemRef,
    queueRef,
    sendEvent: (event, validate) => roomLifecycleRef.current.sendEvent(event, validate),
    setStatus,
    getSettings: () => settingsRef.current,
  });
  const {
    favorites, favoriteIds, seenHistory, topics, topicsRef,
    topicsEditing, setTopicsEditing, topicDraft, setTopicDraft,
    follows, followsRef, followHandles, followFeedCache, followAnchorRef,
    libraryState, libraryError, libraryBusy, pullLibrary, syncLibraryNow,
    librarySyncedLabel, libraryStateLabel,
    recordSeenItem, clearSeenHistory, addTopicPreset, removeTopicPreset,
    handleLikeResultEvent, toggleFavoriteItem, favoriteCurrentItem, dropFavorite,
    onReresolvedItem, commitFollows, commitFollowFeedCache,
    followAuthor, unfollowAuthor, toggleFollowAuthor, enqueueFollowItems,
  } = collections;

  const {
    searchQuery, setSearchQuery, searchBusy, requestFeedback, setRequestFeedback,
    searchPendingRef, searchRequestIdRef, discoveryRequestsRef, ignoredDiscoveryRef,
    seenRequestFields, scheduleSeenBroadcast, notePlaybackProgress,
    canRequestDiscovery, retryDiscovery, clearSearchPending,
    requestSearch, searchTopic,
  } = useDiscovery({
    user, socketRef, cipherRef, roomClosedRef, agentConnectedRef,
    sendEvent: (event, validate) => roomLifecycleRef.current.sendEvent(event, validate),
    setStatus, setSeenRevision,
    queueRef, currentItemRef, userSeenRef, peerSeenRef, watchProgressRef,
    recordSeenItem,
    platformRef,
  });

  const {
    recommendation, recommendPendingRef, recommendAttemptsRef,
    exploreNextBusy, requestRecommendation, requestExploreNext, requestInitialQueue,
    handleRecommendRequestEvent, handleRecommendItemsEvent, handleRecommendActionEvent,
    handleRecommendSettingsEvent, handleAgentSettingsEvent,
    recommendCandidateAction, acceptAllCandidates, toggleAutoRefill,
  } = useRecommendation({
    user, roomId, clientIdRef, sideTab, drawerOpen,
    sendEvent: (event, validate) => roomLifecycleRef.current.sendEvent(event, validate),
    stampIntent: (event) => roomLifecycleRef.current.stampIntent(event),
    setStatus, serverNow, queueRef, queueCursorRef, currentItemRef,
    showItem, commitQueue, isSoloRoom, favorites, replayingRef,
    agentConnectedRef, searchPendingRef,
    canRequestDiscovery, topicsRef, seenRequestFields, setRequestFeedback,
    platformRef,
  });
  settingsRef.current = recommendation.settings;

  const playbackEngine = usePlaybackEngine({ videoRef });
  const {
    playbackRef, seekingRef, localAnchorRef, startGraceUntilRef,
    correctionRef, followPendingRef, mediaProgressRef, bufferingRef,
    debugStatsRef, autoplayBlockedRef, soundEnabledRef,
    userMutedRef: hookUserMutedRef, futureStartRef,
    selfPauseAtRef, selfPlayAtRef,
    playback, setPlayback, autoplayBlocked, isMuted, soundPrompt,
    controlsAwake, following, setFollowing, mediaSample,
    loading, buffering, mediaError, setMediaError, videoAspect, setVideoAspect,
    setLoading, setBuffering, setAutoplayBlocked, setSoundPrompt, setIsMuted,
    sampleMedia, playVideo, wakeControls, sleepControls, toggleControls,
  } = playbackEngine;

  function applyPlayback(next, options = {}) {
    return playbackEngine.applyPlayback(next, options, {
      serverNow, clockSampleAtRef, setClockState, currentItemRef,
      localPlaybackEnabledRef, soloRoomRef, replayingRef, roomClosedRef, socketRef,
    });
  }

  const {
    hostPlayback, localPlaybackEnabled, localPlaybackEnabledRef,
    variantIndex, setVariantIndex, duration, setDuration,
    debugVisible, setDebugVisible, debugVisibleRef,
    qualityPref, localRate, volume, isFullscreen, setIsFullscreen,
    theater, setTheater, nativeVideoFullscreenOnly,
    preferredVariantIndex, resumeFromGesture, followRoom,
    togglePlay, handleMediaPause, handleMediaPlay, toggleMute,
    changeVolume, seekBy, seekTo, currentPosition, chooseQuality, chooseLocalRate,
    toggleFullscreen, toggleNativeVideoFullscreen,
    onLoadedMetadata, onVideoError, retryVideo, changeHostPlayback,
  } = usePlayerControls({
    role, isSoloRoom, soloRoomRef, socketRef, joined, currentItem, currentItemRef,
    videoRef, playerRef, playback, playbackRef, seekingRef, bufferingRef,
    followPendingRef, soundEnabledRef, hookUserMutedRef,
    selfPauseAtRef, selfPlayAtRef, agentConnectedRef,
    following, setFollowing, setLoading, setBuffering, setMediaError,
    setVideoAspect, setAutoplayBlocked, setSoundPrompt, setIsMuted,
    playVideo, applyPlayback, wakeControls, pingClock, serverNow,
    broadcastPlayback: (patch) => roomLifecycleRef.current.broadcastPlayback(patch),
    sendSeek: (target) => roomLifecycleRef.current.sendSeek(target),
    sendEvent: (event, validate) => roomLifecycleRef.current.sendEvent(event, validate),
    setStatus, setDrawerOpen, setMoreOpen,
  });

  function commitQueue(items) {
    hookCommitQueue(items);
  }

  function openSideTab(next) {
    if (next === sideTab) setDrawerOpen((open) => !open);
    else {
      setSideTab(next);
      setDrawerOpen(true);
    }
    setMoreOpen(false);
  }

  function showItem(items, index, options = {}) {
    clearTimeout(futureStartRef.current);
    expectedSourceRef.current = '';
    correctionRef.current = {};
    followPendingRef.current = false;
    seekCommittedRef.current = { value: null, at: 0 };
    seekValueRef.current = 0;
    mediaProgressRef.current = { position: 0, at: 0 };
    ({ items, index } = trimPlayed(items, index));
    const item = items[index];
    if (!item) return;
    const initialPositionMs = Math.max(0, Number(options.initialPositionMs) || 0);
    if (seekFallbackTimerRef.current) { clearTimeout(seekFallbackTimerRef.current); seekFallbackTimerRef.current = null; }
    if (seekKeyDebounceRef.current) { clearTimeout(seekKeyDebounceRef.current); seekKeyDebounceRef.current = null; }
    if (seekBroadcastTimerRef.current) { clearTimeout(seekBroadcastTimerRef.current); seekBroadcastTimerRef.current = null; }
    seekingRef.current = false;
    pointerActiveRef.current = false;
    commitQueue(items);
    setQueueCursor(index);
    currentItemRef.current = item;
    setCurrentItem(item);
    setVariantIndex(preferredVariantIndex(item));
    setPositionMs(initialPositionMs);
    setDuration(0);
    setBuffering(false);
    bufferingRef.current = false;
    setLoading(item.playback !== "site-native");
    setVideoAspect(item.aspect || 16 / 9);
    setAutoplayBlocked(false);
    setSoundPrompt(false);
    setMediaError('');
    watchProgressRef.current = { itemId: item.id, ms: 0, lastAt: 0, lastPosition: 0, done: false };
    const initial = {
      itemId: item.id,
      generation: options.generation || roomSyncRef.current.generation,
      positionMs: initialPositionMs,
      paused: item.playback === "site-native" || Boolean(options.paused),
      anchorServerMs: Number(options.anchorServerMs) || serverNow(),
      rate: 1,
      updatedBy: options.updatedBy || clientIdRef.current,
    };
    playbackRef.current = initial;
    startGraceUntilRef.current = serverNow() + START_GRACE_MS;
    localAnchorRef.current = { at: Date.now(), anchorServerMs: initial.anchorServerMs };
    setPlayback(initial);
  }

  async function handleEnvelope(envelope) {
    if (!envelope || !cipherRef.current) return;
    const dedupeKey = `${String(envelope.senderId)}:${String(envelope.clientSeq)}`;
    if (seenRef.current.has(dedupeKey)) return;
    seenRef.current.add(dedupeKey);

    let event;
    try {
      event = await cipherRef.current.open(envelope);
    } catch {
      setDecryptFailures((count) => count + 1);
      return;
    }

    if (event.type === MSG.PLAYBACK && event.advanceId) {
      if (envelope.senderId === clientIdRef.current && !replayingRef.current) return;
      if (!replayingRef.current && (completedAdvancesRef.current.has(event.advanceId) || waitRef.current?.advanceId !== event.advanceId)) return;
    }
    if (eventFields(event, currentItemRef.current?.id || '').length) intentClockRef.current.observe(event.version);
    if (!acceptIntent(roomSyncRef.current, event, { local: envelope.senderId === clientIdRef.current, currentItemId: currentItemRef.current?.id || '' })) return;
    if (event.type === MSG.PLAYBACK && event.advanceId) {
      completedAdvancesRef.current.add(event.advanceId);
      if (completedAdvancesRef.current.size > 100) completedAdvancesRef.current.delete(completedAdvancesRef.current.values().next().value);
    }
    if (eventFields(event, currentItemRef.current?.id || '').some((f) => f !== 'queue') && envelope.senderId !== clientIdRef.current) {
      waitRef.current = event.advance || null;
    }

    dispatchRoomEvent(envelope, event, {
      MSG, dedupeKey,
      clientIdRef, seenRef, replayingRef,
      intentClockRef, roomSyncRef, currentItemRef, seekingRef, playbackRef,
      localAnchorRef, videoRef, serverNow, applyPlayback,
      queueRef, queueCursorRef, autoFeedSuppressedItemRef,
      showItem: (items, index, opts) => showItem(items, index, opts),
      commitQueue: (items) => hookCommitQueue(items),
      setQueueCursor: (v) => setQueueCursor(v),
      setPlayback, setChat, setStatus, senderName,
      setRequestFeedback, setPositionMs, setDuration,
      clearSearchPending, setSearchResults, discoveryRequestsRef, ignoredDiscoveryRef,
      searchRequestIdRef,
      handleRecommendRequestEvent, handleRecommendItemsEvent,
      handleRecommendActionEvent, handleRecommendSettingsEvent,
      handleAgentSettingsEvent,
      maxQueueItems: recommendation.settings.maxQueueItems,
      handleFollowItemsEvent: (followEvent) => followsFeed.handleRoomEvent(followEvent),
      handleFollowErrorEvent: (errorEvent) => followsFeed.handleRoomError(errorEvent),
      handleLikeResultEvent,
      eventFields, acceptIntent,
      isSoloRoom,
      onReresolvedItem,
    });
  }

  const roomLifecycle = useRoomLifecycle({
    name, roomId, account, roleRef, markShared,
    keyReady, roomKey, joined, roomClosed,
    cipherRef, socketRef, joinedRef, roomClosedRef, clientIdRef, sessionIdRef,
    clockSampleAtRef, clockSamplesRef, clockPingRef, clockRttRef, replayingRef,
    agentConnectedRef, presenceUsersRef, peerSeenRef, participantsRef,
    peerStatusRef, completedAdvancesRef,
    futureStartRef, waitRef, recoveryRef, roomSyncRef, intentClockRef, currentItemRef,
    videoRef, playbackRef, localAnchorRef, seekBroadcastTimerRef,
    soloRoomRef, localPlaybackEnabledRef, bufferingRef, autoplayBlockedRef, expectedSourceRef,
    queueRef, queueCursorRef, setQueueCursor, commitQueue, showItem, setCurrentItem,
    setPlayback, setPositionMs,
    pingClock, warmClock, handleEnvelope, applyPlayback, scheduleSeenBroadcast, serverNow,
    setStatus, setRoomState, setJoinConnecting, setClockState, setJoined,
    setParticipants, setAgentConnected, envelopeLog: envelopeLogRef.current, setRoomClosed, setTheater,
    setOwnerToken, setPeerStatusTick,
  });
  roomLifecycleRef.current = roomLifecycle;
  const {
    joinRoom, retryRoomConnection, stampIntent, sendEvent,
    broadcastPlayback, sendSeek, publishStatus, tickCoordination,
  } = roomLifecycle;

  const followsFeed = useFollows({
    user, follows, followsRef,
    active: sideTab === 'follows',
    joined,
    cache: followFeedCache,
    agentConnected,
    serverUrl: SERVER_URL,
    sendEvent,
    commitFollows,
    onCacheChange: commitFollowFeedCache,
    enqueueItems: enqueueFollowItems,
    setStatus,
    pullLibrary,
    pageSize: recommendation.settings.followPageSize,
  });

  const {
    bulkOpen, setBulkOpen, bulkBusy, bulkLinks, setBulkLinks,
    dialogError, setDialogError, confirmation, setConfirmation, confirmBusy,
    queueManaging, setQueueManaging, tweetId, setTweetId,
    playFavorite, queueFavorite, useFavoritesAsQueue, confirmQueueAction,
    manageQueue, queueNext, queuePrev, queueJump, resolveTweet, addLinksToQueue,
  } = useQueueActions({
    isSoloRoom, favorites, queueRef, queueCursorRef, currentItemRef, playbackRef,
    participantsRef, peerStatusRef, socketRef, clientIdRef, sessionIdRef,
    waitRef, agentConnectedRef, roleRef,
    maxQueueItems: recommendation.settings.maxQueueItems,
    serverNow, stampIntent, sendEvent, showItem, setStatus,
    defaultPlatform: platformRef.current,
  });

  const [embedHost, setEmbedHost] = useState(null);
  const embedShimRef = useRef(null);

  const handleMediaEnded = useEvent((video) => {
    if (!video || video !== videoRef.current || !localPlaybackEnabledRef.current || seekingRef.current) return;
    if (playbackRef.current?.paused !== false || video.dataset.itemId !== currentItemRef.current?.id) return;
    const eligible = socketRef.current?.signalSupported
      ? eligiblePeers(participantsRef.current, peerStatusRef.current, serverNow()) : null;
    const self = `${clientIdRef.current}/${sessionIdRef.current}`;
    if (eligible?.length && eligible[0] !== self) return;
    if (queueCursorRef.current + 1 < queueRef.current.length) {
      queueNext(true);
      return;
    }
    const end = Number.isFinite(video.duration) ? video.duration : video.currentTime;
    broadcastPlayback({ paused: true, positionMs: Math.round(end * 1000) });
    setStatus('队列已经播完，可以用随机推荐补充或手动搜索');
  });

  // Keep videoRef.current pointing at the real <video> element whenever a
  // YouTube shim is not active. Without this callback, Player binding
  // videoElementRef left videoRef.current null for X videos!
  const bindVideoElement = useCallback((el) => {
    videoElementRef.current = el;
    if (el) {
      if (!embedShimRef.current) videoRef.current = el;
    } else if (videoRef.current !== embedShimRef.current) {
      videoRef.current = null;
    }
  }, []);

  // Controlled embeds use the same playback ref as the native video element.
  const embeddedSite = sitePlayer(currentItem, location.hostname);
  const nativeSite = embeddedSite && !embeddedSite.interactive;
  const controlledEmbed = Boolean(isYouTubeItem(currentItem) || embeddedSite?.interactive);
  const embedItemId = controlledEmbed ? String(currentItem?.id || '') : '';
  useEffect(() => {
    if (!embedHost || !embedItemId || !localPlaybackEnabled) return undefined;
    const createShim = embeddedSite ? createSiteShim : createYouTubeShim;
    const shim = createShim({
      host: 'https://www.youtube-nocookie.com',
      itemId: embedItemId,
      hostEl: embedHost,
      onAutoplayBlocked: () => {
        if (embedShimRef.current === shim && playbackRef.current?.paused === false) {
          setAutoplayBlocked(true);
          setSoundPrompt(false);
        }
      },
      onReady: () => {
        if (embedShimRef.current !== shim) return;
        setMediaError('');
        setLoading(false);
        bufferingRef.current = false;
        setBuffering(false);
        playerApiRef.current.onLoadedMetadata({ currentTarget: shim });
      },
      onStateChange: (flags) => {
        if (embedShimRef.current !== shim) return;
        if (flags.playing) {
          setAutoplayBlocked(false);
          startGraceUntilRef.current = Math.max(startGraceUntilRef.current, serverNow() + START_GRACE_MS);
          setMediaError('');
          setLoading(false);
          bufferingRef.current = false;
          setBuffering(false);
          const d = Number(shim.duration);
          if (Number.isFinite(d) && d > 0) setDuration(d);
          sampleMedia({ serverNow, roomPositionMs, debugVisibleRef, clockRttRef });
        } else if (flags.buffering) {
          bufferingRef.current = true;
          setBuffering(true);
        } else if (flags.paused) {
          bufferingRef.current = false;
          setBuffering(false);
          sampleMedia({ serverNow, roomPositionMs, debugVisibleRef, clockRttRef });
        }
      },
      onError: (code) => {
        if (embedShimRef.current !== shim) return;
        setLoading(false);
        bufferingRef.current = false;
        setBuffering(false);
        if (embeddedSite) { setMediaError(String(code)); return; }
        const reasons = {
          2: '视频 ID 无效',
          5: 'HTML5 播放器异常，可重试一次',
          100: '视频已被删除或设为私享',
          101: '作者禁止在外部网站嵌入播放',
          150: '作者禁止在外部网站嵌入播放',
          api_load_failed: '无法加载 YouTube 播放器脚本，请检查网络',
        };
        const msg = code === 'api_load_failed'
          ? reasons.api_load_failed
          : `${reasons[code] || `播放器错误 ${code}`}（YouTube ${code}）`;
        setMediaError(msg);
      },
    });
    embedShimRef.current = shim;
    videoRef.current = shim;
    const onTimeUpdate = () => {
      if (videoRef.current !== shim || seekingRef.current) return;
      if (Number.isFinite(shim.duration) && shim.duration > 0) setDuration(shim.duration);
      playerApiRef.current.notePlaybackProgress(shim);
      setPositionMs(Math.round(shim.currentTime * 1000));
    };
    shim.addEventListener('timeupdate', onTimeUpdate);
    shim.addEventListener('ended', () => handleMediaEnded(shim));
    shim.mount();
    return () => {
      embedShimRef.current = null;
      if (videoRef.current === shim) videoRef.current = videoElementRef.current;
      shim.destroy();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [embedHost, embedItemId, localPlaybackEnabled, handleMediaEnded]);

  const seekOriginRef = useRef(null);
  function beginSeek() {
    if (seekingRef.current || !socketRef.current?.connected) return;
    seekOriginRef.current = { itemId: currentItemRef.current?.id, position: currentPosition() };
    hookBeginSeek();
    seekingRef.current = true;
  }
  function onSeek(event) {
    if (!socketRef.current?.connected) return;
    seekingRef.current = true;
    hookOnSeek(event);
    setPositionMs(seekRefs.seekValueRef.current * 1000);
  }
  function cancelSeek() {
    if (!seekingRef.current) return;
    clearSeekTimers();
    seekingRef.current = false;
    seekRefs.pointerActiveRef.current = false;
    seekRefs.seekLiveRef.current.value = null;
    const origin = seekOriginRef.current;
    seekOriginRef.current = null;
    const video = videoRef.current;
    if (soloRoomRef.current && origin && video?.dataset.itemId === origin.itemId) {
      try { video.currentTime = origin.position; } catch { /* Media changed during the drag. */ }
      setPositionMs(origin.position * 1000);
    }
    applyPlayback(playbackRef.current, { force: true });
  }
  function endSeek(value) {
    if (!seekingRef.current) return;
    if (!socketRef.current?.connected) { cancelSeek(); return; }
    seekOriginRef.current = null;
    hookEndSeek({ value });
    seekingRef.current = false;
    correctionRef.current = { lastSeekAt: serverNow() };
    sendSeek(seekRefs.seekValueRef.current);
  }

  const {
    beginSeek: hookBeginSeek, onSeek: hookOnSeek,
    endSeek: hookEndSeek, clearSeekTimers, commitSeekDebounced, seekInputRef,
  } = useSeek({ videoRef, seekRef: seekRefs, onCommit: () => endSeek(), onCancel: cancelSeek });
  useEffect(() => { cancelSeek(); }, [roomState, currentItem?.id]);

  const {
    stage, accent, stageFill, stageImmersive,
    stagePanelsOpen, setStagePanelsOpen, queueSheetOpen, setQueueSheetOpen,
    captionExpanded, setCaptionExpanded, setStageEl, appRef, stageTrackRef,
    stageHudRef, stageNarrow, stagePanelOpen, stageQueuePrev, stageQueueNext,
    stageGesture, toggleStageFill, toggleStageImmersive, switchShell, onVideoClick,
  } = useStageMode({
    roomId, initialShell: shell, currentItem, queue, queueCursor,
    isSoloRoom, localRate, videoRef, mediaSample, controlsAwake,
    wakeControls, sleepControls, toggleControls, togglePlay,
    queuePrev, queueNext, roomState,
    findNext: () => { setSideTab('discover'); setDrawerOpen(true); },
    drawerOpen, moreOpen, stageMenuOpen, membersOpen, bulkOpen, confirmation,
    autoRefill: recommendation.autoRefill, queueManaging, autoplayBlocked, mediaError, setMoreOpen,
    agentConnectedRef, recommendPendingRef, searchPendingRef,
    defaultRecommendMode: recommendation.settings.defaultRecommendMode,
    requestRecommendation, setStatus,
  });

  useFeedPanel(stage && stageNarrow && (queueSheetOpen || drawerOpen), () => {
    setDrawerOpen(false);
    setQueueSheetOpen(false);
    setStagePanelsOpen(false);
  });

  // Room-level lifecycle & UI housekeeping effects.
  useEffect(() => { roleRef.current = role; }, [role]);
  useEffect(() => { followAnchorRef.current = ''; }, [currentItem?.id, followAnchorRef]);

  useEffect(() => () => {
    clearTimeout(futureStartRef.current);
    waitRef.current = null;
    recoveryRef.current = null;
    socketRef.current?.disconnect();
  }, [futureStartRef]);

  useEffect(() => {
    const list = chatListRef.current;
    if (list) list.scrollTop = list.scrollHeight;
  }, [chat, sideTab, drawerOpen]);

  useEffect(() => {
    if (!membersOpen) return undefined;
    const closeOnOutside = (e) => { if (!membersMenuRef.current?.contains(e.target)) setMembersOpen(false); };
    const closeOnEscape = (e) => { if (e.key === 'Escape') setMembersOpen(false); };
    document.addEventListener('pointerdown', closeOnOutside);
    document.addEventListener('keydown', closeOnEscape);
    return () => {
      document.removeEventListener('pointerdown', closeOnOutside);
      document.removeEventListener('keydown', closeOnEscape);
    };
  }, [membersOpen]);

  useEffect(() => {
    if (!moreOpen) return undefined;
    const closeOnOutside = (e) => { if (!moreMenuRef.current?.contains(e.target)) setMoreOpen(false); };
    const closeOnEscape = (e) => { if (e.key === 'Escape') setMoreOpen(false); };
    document.addEventListener('pointerdown', closeOnOutside);
    document.addEventListener('keydown', closeOnEscape);
    return () => {
      document.removeEventListener('pointerdown', closeOnOutside);
      document.removeEventListener('keydown', closeOnEscape);
    };
  }, [moreOpen]);

  useEffect(() => {
    if (!stageMenuOpen) return undefined;
    const closeOnOutside = (e) => { if (!stageMenuRef.current?.contains(e.target)) setStageMenuOpen(false); };
    const closeOnEscape = (e) => { if (e.key === 'Escape') setStageMenuOpen(false); };
    document.addEventListener('pointerdown', closeOnOutside);
    document.addEventListener('keydown', closeOnEscape);
    return () => {
      document.removeEventListener('pointerdown', closeOnOutside);
      document.removeEventListener('keydown', closeOnEscape);
    };
  }, [stageMenuOpen]);

  useEffect(() => {
    if (!bulkOpen && !drawerOpen) return undefined;
    const closeOnEscape = (e) => {
      if (e.key !== 'Escape' || document.querySelector('dialog[open]')) return;
      setDrawerOpen(false);
    };
    document.addEventListener('keydown', closeOnEscape);
    return () => document.removeEventListener('keydown', closeOnEscape);
  }, [bulkOpen, drawerOpen]);

  useEffect(() => {
    if (!isSoloRoom || !recommendation.autoRefill || !joined || roomClosed || !agentConnected || playback?.paused !== false
      || recommendPendingRef.current || searchPendingRef.current
      || !socketRef.current?.connected) return;
    if (autoFeedSuppressedItemRef.current === currentItemRef.current?.id) return;
    const key = autoFeedKey(queue, queueCursor, participants, clientIdRef.current, {
      threshold: recommendation.settings.autoQueueThreshold,
      maxItems: recommendation.settings.maxQueueItems,
    });
    const attempts = recommendAttemptsRef.current;
    if (!key || attempts.has(key)) return;
    attempts.add(key);
    if (attempts.size > 100) attempts.delete(attempts.values().next().value);
    void requestRecommendation({ origin: 'auto', mode: recommendation.settings.defaultRecommendMode });
  }, [
    isSoloRoom, joined, roomClosed, agentConnected, playback?.paused, queue, queueCursor,
    participants, searchBusy, recommendation.autoRefill, recommendation.settings.defaultRecommendMode,
    recommendation.settings.autoQueueThreshold, recommendation.settings.maxQueueItems,
  ]);

  useEffect(() => {
    if (!isSoloRoom || !joined || !agentConnected || libraryState !== 'ready'
      || roomInfo?.ownerUserId !== user.id || (!topics.length && !(platform === 'bilibili' && recommendation.settings.bilibiliHomeSupported))
      || initialQueueRoomRef.current === roomId) return;
    if (queueRef.current.length || currentItemRef.current) return;
    initialQueueRoomRef.current = roomId;
    void requestInitialQueue();
  }, [isSoloRoom, joined, agentConnected, libraryState, roomInfo?.ownerUserId, user.id, roomId, topics, platform, recommendation.settings.bilibiliHomeSupported]);

  // Socket.IO reconnects transient failures itself. Nudge it on browser wake
  // and network restoration in case a suspended tab missed its reconnect timer.
  useEffect(() => {
    if (!joined || roomClosed) return undefined;
    const reconnectIfReady = () => {
      const socket = socketRef.current;
      if (!document.hidden && navigator.onLine && socket?.active && !socket.connected) {
        socket.connect();
      }
    };
    document.addEventListener('visibilitychange', reconnectIfReady);
    window.addEventListener('online', reconnectIfReady);
    window.addEventListener('pageshow', reconnectIfReady);
    return () => {
      document.removeEventListener('visibilitychange', reconnectIfReady);
      window.removeEventListener('online', reconnectIfReady);
      window.removeEventListener('pageshow', reconnectIfReady);
    };
  }, [joined, roomClosed]);

  useEffect(() => {
    const timer = setInterval(() => {
      if (!clockIsFresh(clockSampleAtRef.current, Date.now())) setClockState('stale');
      sampleMedia({ serverNow, roomPositionMs, debugVisibleRef, clockRttRef });
      publishStatus();
      tickCoordination();
      setWaitingForPeers(Boolean(waitRef.current));
      if (seekingRef.current) return;
      const video = videoRef.current;
      const current = playbackRef.current;
      const item = currentItemRef.current;
      if (!localPlaybackEnabledRef.current) {
        if (current && item && current.itemId === item.id) setPositionMs(roomPositionMs(current, serverNow()));
        return;
      }
      if (!video || !current || !item || current.itemId !== item.id) return;
      applyPlayback(current, { sampled: true });
    }, 1000);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useRoomKeyboard({ playerRef, playerApiRef, setTheater });

  const { prefetchRef, prefetchUrl, warmRef, warmUrl } = usePrefetch({
    nextItem, qualityPref, joined,
    aheadItem: stage && queueCursor >= 0 ? (queue[queueCursor + 2] || null) : null,
    mainRef: videoRef,
    localEnabled: localPlaybackEnabled,
    isSoloRoom,
    targetSeconds: recommendation.settings.prefetchTargetSeconds,
    minStartSeconds: stage ? 0.8 : recommendation.settings.prefetchMinStartSeconds,
  });

  // Stable identities for the memoized side panels.
  const requestSearchStable = useEvent(requestSearch);
  const onSelectTab = useEvent(openSideTab);
  const onCloseDrawer = useEvent(() => setDrawerOpen(false));
  const onToggleManaging = useEvent(() => setQueueManaging((value) => !value));
  const onOpenBulk = useEvent(() => setBulkOpen(true));
  const onJumpToItem = useEvent((index) => queueJump(index));
  const onManageQueue = useEvent((action, itemId) => manageQueue(action, itemId));
  const onToggleFavoriteItem = useEvent((item) => toggleFavoriteItem(item));
  const onToggleFollowAuthor = useEvent((item) => toggleFollowAuthor(item));
  const onToggleTopicsEditing = useEvent(() => setTopicsEditing((value) => !value));
  const onAddTopic = useEvent(() => addTopicPreset());
  const onRemoveTopic = useEvent((topic) => removeTopicPreset(topic));
  const onSearchTopic = useEvent((topic) => searchTopic(topic));
  const onRequestRecommendation = useEvent((mode) => requestRecommendation({ origin: 'manual', mode }));
  const onRecommendCandidate = useEvent((item, action, placement) => recommendCandidateAction(item, action, placement));
  const onAcceptAllCandidates = useEvent(() => acceptAllCandidates());
  const onToggleAutoRefill = useEvent((checked) => toggleAutoRefill(checked));
  const onUseFavoritesAsQueue = useEvent(() => useFavoritesAsQueue());
  const onPlayFavorite = useEvent((item) => playFavorite(item));
  const onQueueFavorite = useEvent((item) => queueFavorite(item));
  const onRemoveFavorite = useEvent((id) => dropFavorite(id));
  const onPlayHistoryItem = useEvent((item) => playFavorite(item));
  const onQueueHistoryItem = useEvent((item) => queueFavorite(item));
  const onClearSeenHistory = useEvent(() => clearSeenHistory());
  const onOpenDiscover = useEvent(() => openSideTab('discover'));
  const onAddFollow = useEvent((raw) => followAuthor(raw));
  const onRemoveFollow = useEvent((raw) => unfollowAuthor(raw));
  const onRefreshFollowAuthor = useEvent((handle) => followsFeed.refreshAuthor(handle));
  const onQueueFollowItems = useEvent((items) => followsFeed.queueItems(items));
  const onConnectFollowExtension = useEvent((raw) => followsFeed.connectExtension(raw));
  const onSendChat = useEvent((message) => sendEvent({ type: MSG.CHAT, ...message }));
  const onCaptureMarker = useEvent(() => {
    const itemId = currentItemRef.current?.id;
    if (!itemId || playbackRef.current?.itemId !== itemId) return null;
    return { itemId, positionMs: Math.max(0, Math.round(currentPosition() * 1000)) };
  });
  const onJumpToMarker = useEvent((marker) => {
    if (marker.itemId === currentItemRef.current?.id && socketRef.current?.connected && roomState === 'connected') {
      seekTo(marker.positionMs / 1000);
    }
  });
  const senderName = useEvent((senderId) => {
    if (senderId === 'agent') return '电脑端';
    return participants.find((participant) => participant.clientId === senderId)?.name
      || senderId.slice(0, 8);
  });
  const search = useMemo(() => ({
    searchQuery, setSearchQuery, searchBusy,
    requestSearch: requestSearchStable, results: searchResults, enqueue: onQueueFavorite, openLinks: () => setBulkOpen(true),
  }), [searchQuery, searchBusy, requestSearchStable, searchResults, onQueueFavorite]);

  if (!roomKey || roomClosed || !joined) {
    return (
      <RoomGate
        roomId={roomId}
        roomKey={roomKey}
        roomInfo={roomInfo}
        roomInfoState={roomInfoState}
        roomClosed={roomClosed}
        joined={joined}
        isPublicRoom={isPublicRoom}
        isSoloRoom={isSoloRoom}
        user={user}
        theme={theme}
        onToggleTheme={toggleTheme}
        onLogout={onLogout}
        manualKey={manualKey}
        onManualKeyChange={setManualKey}
        useManualKey={useManualKey}
        keyError={keyError}
        keyReady={keyReady}
        joinConnecting={joinConnecting}
        joinRoom={joinRoom}
        roomState={roomState}
        toastMessage={toastMessage}
        retryRoomConnection={retryRoomConnection}
        onRetryRoomInfo={retryRoomInfo}
      />
    );
  }

  const variant = currentItem?.variants?.[variantIndex] || null;
  // X items must match the variant URL exactly; the shim matches by its own
  // currentSrc marker so mediaReady() can distinguish them.
  expectedSourceRef.current = controlledEmbed
    ? (embeddedSite ? 'embed:' : 'youtube:') + currentItem.id
    : variant?.url ? new URL(variant.url, location.href).href : '';
  const favoriteActive = Boolean(currentItem && favoriteIds.has(currentItem.id));
  const playbackState = localPlaybackState({
    enabled: localPlaybackEnabled,
    hasItem: Boolean(currentItem),
    loading,
    buffering,
    autoplayBlocked,
    mediaError,
    paused: playback?.paused !== false,
    videoPaused: mediaSample.paused,
    advancing: mediaSample.advancing,
    seeking: mediaSample.seeking,
    drift: mediaSample.drift,
    clockFresh: clockState === 'fresh' && clockIsFresh(clockSampleAtRef.current, Date.now()),
  });
  const roomStatus = roomStateInfo(roomState);
  void peerStatusTick;
  const peerWatch = isSoloRoom
    ? { count: 0, detail: '' }
    : peerWatchInfo(people, peerStatusRef.current, serverNow(), clientIdRef.current);
  const syncStatus = syncStateInfo({
    roomState,
    localState: playbackState,
    sharedPaused: playback?.paused !== false,
    waitingForPeers: waitingForPeers && !isSoloRoom,
  });

  playerApiRef.current = {
    setLoading, setBuffering, setMediaError, setIsMuted, setAutoplayBlocked, setSoundPrompt,
    setMoreOpen, setBulkOpen, setDebugVisible, setIsFullscreen,
    applyPlayback, serverNow,
    sampleMedia: () => sampleMedia({ serverNow, roomPositionMs, debugVisibleRef, clockRttRef }),
    notePlaybackProgress, onLoadedMetadata, onVideoError, onVideoClick,
    stagePointerDown: stageGesture.onPointerDown,
    toggleStageImmersive, switchShell,
    stageWasGestureFlip: stageGesture.wasGestureFlip,
    stageConsumeGestureFlip: stageGesture.consumeGestureFlip,
    toggleStageFill, openChat: () => { setQueueSheetOpen(false); if (stageImmersive) setStagePanelsOpen(true); setSideTab('chat'); setDrawerOpen(true); }, queueNext, queuePrev, broadcastPlayback, sendEvent, setStatus,
    retryVideo, changeHostPlayback, resumeFromGesture, togglePlay, toggleMute,
    handleMediaPause, handleMediaPlay, handleMediaEnded, changeVolume, toggleFullscreen,
    toggleNativeVideoFullscreen, followRoom, favoriteCurrentItem, toggleFollowAuthor,
    requestExploreNext, seekBy, chooseQuality, chooseLocalRate,
    beginSeek, endSeek, cancelSeek, onSeek, commitSeekDebounced, wakeControls,
  };

  const inviteUrl = `${location.origin}/s/${roomId}${isPublicRoom ? '' : '#k=' + encodeURIComponent(roomKey)}`;
  async function openInvite() {
    if (inviteBusy) return;
    setInviteOpen(true);
    setInviteError('');
    if (!isSoloRoom) return;
    setInviteBusy(true);
    try {
      // Capture the actual frame before leaving local-only speed control.
      const outcome = await broadcastPlayback({ rate: 1, positionMs: Math.round(currentPosition() * 1000) });
      if (outcome && !outcome.ok) throw new Error(outcome.message);
      await enableSharing();
    } catch (err) {
      setInviteError(err.message);
    } finally { setInviteBusy(false); }
  }

  const queuePanelNode = (
    <QueuePanel
      queue={queue}
      queueCursor={queueCursor}
      isSoloRoom={isSoloRoom}
      feed={stage} connected={roomState === 'connected'}
      managing={queueManaging}
      sheetOpen={stage && stageNarrow ? queueSheetOpen : false}
      favoriteIds={favoriteIds}
      followHandles={followHandles}
      onToggleFollowAuthor={onToggleFollowAuthor}
      onToggleManaging={onToggleManaging}
      onBulkOpen={onOpenBulk}
      onJump={(index) => {
        onJumpToItem(index);
        setQueueSheetOpen(false);
      }}
      onManage={onManageQueue}
      onToggleFavorite={onToggleFavoriteItem}
    />
  );
  const topicStripNode = (
    <TopicStrip
      topics={topics}
      agentConnected={agentConnected}
      searchBusy={searchBusy}
      onSearchTopic={(topic) => {
        setQueueSheetOpen(false);
        setSideTab('discover');
        setDrawerOpen(true);
        onSearchTopic(topic);
      }}
    />
  );
  const stageQueueBar = stage && stageNarrow;

  return (
    <div
      className={`app${stage ? ' stage-shell' : ''}${stage && !controlsAwake ? ' stage-controls-idle' : ''}${stage && stagePanelOpen ? ' stage-panel-open' : ''}${stage && stageImmersive ? ' stage-immersive' : ''}${stage && stageImmersive && stagePanelsOpen ? ' stage-panels-open' : ''}${stage && (isFullscreen || theater) ? ' stage-fullscreen' : ''}`}
      data-accent={accent}
      data-fill={stage ? stageFill : undefined}
      ref={appRef}
    >
      {stage ? <div className="stage-ambient" aria-hidden="true" /> : null}

      {inviteOpen && (
        <RoomDialog title="邀请一起看" onClose={() => setInviteOpen(false)}>
          <h2>邀请一起看</h2>
          {inviteBusy ? <p role="status">正在开启多人观看…</p> : isSoloRoom ? (
            <><p role="alert">{inviteError}</p><button className="btn secondary" onClick={openInvite}>重试</button></>
          ) : (
            <>
              <p>朋友登录后打开链接，就能加入当前队列并同步播放。</p>
              <input className="input" aria-label="邀请链接" readOnly value={inviteUrl} onFocus={e => e.target.select()} />
              {inviteError && <p role="status">{inviteError}</p>}
              <button className="btn primary" onClick={async () => {
                try { await navigator.clipboard.writeText(inviteUrl); setInviteError('邀请链接已复制'); }
                catch { setInviteError('请选中上方链接并复制'); }
              }}>复制链接</button>
              {navigator.share && <button className="btn secondary" onClick={() => navigator.share({ title: '一起看', url: inviteUrl }).catch(e => {
                if (e.name !== 'AbortError') setInviteError('请复制上方链接');
              })}>分享</button>}
            </>
          )}
          <button className="text-button" onClick={() => setInviteOpen(false)}>关闭</button>
        </RoomDialog>
      )}
      <RoomTopbar
        roomId={roomId}
        roomInfo={roomInfo}
        isPublicRoom={isPublicRoom}
        isSoloRoom={isSoloRoom}
        stage={stage}
        user={user}
        theme={theme}
        onToggleTheme={toggleTheme}
        onLogout={onLogout}
        onDisconnect={() => socketRef.current?.disconnect()}
        membersMenuRef={membersMenuRef}
        membersOpen={membersOpen}
        onToggleMembers={() => setMembersOpen((open) => !open)}
        people={people}
        capacity={capacity}
        ownClientId={clientIdRef.current}
        peerStatusRef={peerStatusRef}
        serverNow={serverNow}
        waitingForPeers={waitingForPeers}
        roomStatus={roomStatus}
        roomState={roomState}
        joinConnecting={joinConnecting}
        onRetryConnection={retryRoomConnection}
        agentConnected={agentConnected}
        onCopyInvite={openInvite}
        onPlaybackOptions={currentItem ? () => setMoreOpen(true) : null}
        stageMenuRef={stageMenuRef}
        stageMenuOpen={stageMenuOpen}
        onToggleStageMenu={() => setStageMenuOpen((open) => !open)}
        onCloseStageMenu={() => setStageMenuOpen(false)}
      />

      <main className="workspace">
        <section className="stage" aria-label="播放器" ref={setStageEl}>
          {stage ? <StageHud ref={stageHudRef} /> : null}
          {stage && stageImmersive ? (
            <button
              type="button"
              className={`stage-panels-toggle${stagePanelsOpen ? ' active' : ''}`}
              onClick={() => setStagePanelsOpen((open) => !open)}
              aria-expanded={stagePanelsOpen}
              title={stagePanelsOpen ? '收起面板' : '打开面板'}
            >
              <Icon name="panel" size={16} />
              <span>面板</span>
            </button>
          ) : null}

          {currentItem ? (
            <>
              {nativeSite ? <section ref={playerRef} className={'native-site-player' + (theater ? ' theater' : '')} aria-label={embeddedSite.label}>
                {localPlaybackEnabled && <iframe key={currentItem.id} src={embeddedSite.embed} title={embeddedSite.label + ' 播放器'} allow="autoplay; fullscreen; picture-in-picture" allowFullScreen />}
                <div className="native-site-actions">
                  <button type="button" aria-pressed={infoHidden} onClick={toggleInfo}>{infoHidden ? '显示简介' : '隐藏简介'}</button>
                  <button type="button" onClick={toggleFullscreen}>{isFullscreen || theater ? '退出全屏' : '全屏播放'}</button>
                  <AuthorAction item={currentItem} onToggle={onToggleFollowAuthor} />
                  <button type="button" aria-pressed={favoriteActive} onClick={favoriteCurrentItem}>{favoriteActive ? '已收藏' : '收藏'}</button>
                  <a href={embeddedSite.url} target="_blank" rel="noreferrer">在{embeddedSite.label}打开</a>
                  <button type="button" onClick={() => queuePrev()} disabled={queueCursor < 1}>上一条</button>
                  <button type="button" onClick={() => queueNext()} disabled={!nextItem}>下一条</button>
                </div>
                {!infoHidden && <div className="native-site-caption">
                  <strong>{currentItem.text || embeddedSite.label}</strong>
                  {currentItem.handle && <span>{currentItem.handle}</span>}
                  <small>{localPlaybackEnabled ? '房间同步选片，各自控制播放进度' : '本机播放已关闭'}</small>
                </div>}
              </section> : <Player
                videoRef={videoRef}
                onVideoRef={bindVideoElement}
                playerRef={playerRef}
                seekInputRef={seekInputRef}
                moreMenuRef={moreMenuRef}
                watchProgressRef={watchProgressRef}
                currentItemRef={currentItemRef}
                playbackRef={playbackRef}
                seekingRef={seekingRef}
                bufferingRef={bufferingRef}
                startGraceUntilRef={startGraceUntilRef}
                positionStore={positionStoreRef.current}
                api={playerApiRef}
                currentItem={currentItem}
                variant={variant}
                stageMode={stage}
                stageFill={stageFill}
                stageImmersive={stageImmersive}
                stageTrackRef={stageTrackRef}
                stagePrevItem={stageQueuePrev}
                stageNextItem={stageQueueNext}
                isSoloRoom={isSoloRoom}
                localPlaybackEnabled={localPlaybackEnabled}
                isEmbedded={controlledEmbed}
                onHostRef={setEmbedHost}
                generation={roomSyncRef.current.generation}
                preloadAuto={isSoloRoom || waitRef.current?.generation === roomSyncRef.current.generation}
                playbackPaused={playback?.paused !== false}
                loading={loading}
                buffering={buffering}
                mediaError={mediaError}
                videoAspect={videoAspect}
                soundPrompt={soundPrompt}
                autoplayBlocked={autoplayBlocked}
                controlsAwake={controlsAwake}
                isMuted={isMuted}
                volume={volume}
                following={following}
                roomState={roomState}
                duration={duration}
                isFullscreen={isFullscreen}
                theater={theater}
                nativeFullscreenAvailable={nativeVideoFullscreenOnly}
                nativeFullscreenActive={isFullscreen && nativeVideoFullscreenOnly}
                moreOpen={moreOpen}
                debugVisible={debugVisible}
                debugStore={debugStatsRef.current}
                qualityPref={qualityPref}
                localRate={isSoloRoom ? localRate : 1}
                favoriteActive={favoriteActive}
                infoHidden={infoHidden}
                toggleInfo={toggleInfo}
                followAuthorActive={Boolean(currentItem?.handle || currentItem?.channelId)
                  && followHandles.has(followKey(currentItem))}
                exploreNextBusy={exploreNextBusy}
                agentConnected={agentConnected}
                queueLength={queue.length}
                queueCursor={queueCursor}
                maxQueueItems={recommendation.settings.maxQueueItems}
                exploreNextLimit={recommendation.settings.exploreNextLimit}
                syncLabel={syncStatus.label}
                syncTone={syncStatus.tone}
                syncTitle={`${syncStatus.detail}：${localPlaybackLabel(playbackState)}${peerWatch.detail ? `；同伴${peerWatch.detail}` : ''}`}
              />}

              <div className="stage-dock">
                {stageQueueBar ? null : queuePanelNode}
                {stageQueueBar ? null : topicStripNode}

                {prefetchUrl ? (
                  <div className="prefetch" aria-hidden="true">
                    <video
                      key={prefetchUrl}
                      ref={prefetchRef}
                      preload="none"
                      muted
                      playsInline
                      referrerPolicy="no-referrer"
                    />
                  </div>
                ) : null}

                {warmUrl ? (
                  <div className="prefetch" aria-hidden="true">
                    <video
                      key={warmUrl}
                      ref={warmRef}
                      preload="none"
                      muted
                      playsInline
                      referrerPolicy="no-referrer"
                    />
                  </div>
                ) : null}

                {!infoHidden && !nativeSite && <article className={`now-playing${captionExpanded ? ' is-expanded' : ''}`}>
                  <div className="now-head">
                    <strong>{currentItem.handle ? '@' + currentItem.handle : SITE_NAMES[currentItem.platform] || '视频'}</strong>
                    <span className="meta">
                      {currentItem.variants.length ? currentItem.variants.length + ' 档清晰度' : SITE_NAMES[currentItem.platform]}
                      {variant ? ` · ${Math.round((variant.bitrate || 0) / 1000)} kbps` : ''}
                    </span>
                    <button
                      type="button"
                      className={`text-button now-favorite favorite-toggle${favoriteActive ? ' active' : ''}`}
                      onClick={favoriteCurrentItem}
                      aria-pressed={favoriteActive}
                      title={favoriteActive ? '取消收藏' : '收藏这个视频'}
                    >
                      <Icon name="star" size={15} fill={favoriteActive ? 'currentColor' : 'none'} />
                      {favoriteActive ? '已收藏' : '收藏'}
                    </button>
                  </div>
                  {currentItem.text ? (
                    <p
                      onClick={stage ? () => {
                        setCaptionExpanded((value) => !value);
                        wakeControls();
                      } : undefined}
                      title={stage ? (captionExpanded ? '点击收起文案' : '点击展开全文') : undefined}
                    >
                      {currentItem.text}
                    </p>
                  ) : (
                    <p className="muted">这条视频没有文字内容</p>
                  )}
                </article>}
              </div>
            </>
          ) : (
            <div className="screen-empty">
              <span className="empty-icon"><Icon name="film" size={22} /></span>
              <p className="empty-lead">
                {role === 'host'
                  ? '还没有视频，粘贴一条视频链接就能开始。'
                  : agentConnected
                    ? '找一条视频，开始观看。'
                    : '解析端离线，暂时不能载入新视频；队列里的视频仍可播放。'}
              </p>
              {role === 'host' ? (
                <button
                  type="button"
                  className="btn secondary"
                  onClick={() => openSideTab('parse')}
                >
                  打开解析台
                </button>
              ) : (
                <button className="btn primary" onClick={() => openSideTab('discover')}>找第一条视频</button>
              )}
              <button type="button" className="text-button" onClick={switchShell}>
                {stage ? '切换到经典界面' : '切换到手机剧场'}
              </button>
            </div>
          )}
        </section>

        <RoomSideDrawer
          drawerOpen={drawerOpen}
          onCloseDrawer={onCloseDrawer}
          sideTab={sideTab}
          onSelectTab={onSelectTab}
          role={role}
          roomId={roomId}
          isPublicRoom={isPublicRoom}
          isSoloRoom={isSoloRoom}
          roomInfo={roomInfo}
          user={user}
          ownerToken={ownerToken}
          agentConnected={agentConnected}
          requestFeedback={requestFeedback}
          onRetryDiscovery={retryDiscovery}
          platform={platform}
          onPlatformChange={selectPlatform}
          search={search}
          topics={topics}
          topicsEditing={topicsEditing}
          topicDraft={topicDraft}
          onToggleTopicsEditing={onToggleTopicsEditing}
          onTopicDraft={setTopicDraft}
          onAddTopic={onAddTopic}
          onRemoveTopic={onRemoveTopic}
          onSearchTopic={onSearchTopic}
          currentItemRef={currentItemRef}
          recommendation={recommendation}
          currentItem={currentItem}
          queue={queue}
          onRequestRecommendation={onRequestRecommendation}
          onRecommendCandidate={onRecommendCandidate}
          onAcceptAllCandidates={onAcceptAllCandidates}
          onToggleAutoRefill={onToggleAutoRefill}
          followHandles={followHandles}
          onToggleFollowAuthor={onToggleFollowAuthor}
          favorites={favorites}
          onUseFavoritesAsQueue={onUseFavoritesAsQueue}
          onPlayFavorite={onPlayFavorite}
          onQueueFavorite={onQueueFavorite}
          onRemoveFavorite={onRemoveFavorite}
          onOpenDiscover={onOpenDiscover}
          seenHistory={seenHistory}
          onPlayHistoryItem={onPlayHistoryItem}
          onQueueHistoryItem={onQueueHistoryItem}
          onClearSeenHistory={onClearSeenHistory}
          follows={follows}
          followsFeed={followsFeed}
          queuedIds={queuedIds}
          onConnectFollowExtension={onConnectFollowExtension}
          onAddFollow={onAddFollow}
          onRemoveFollow={onRemoveFollow}
          onRefreshFollowAuthor={onRefreshFollowAuthor}
          onQueueFollowItems={onQueueFollowItems}
          libraryState={libraryState}
          libraryError={libraryError}
          libraryBusy={libraryBusy}
          libraryStateLabel={libraryStateLabel}
          librarySyncedLabel={librarySyncedLabel}
          onSyncLibraryNow={syncLibraryNow}
          hostPlayback={hostPlayback}
          onChangeHostPlayback={changeHostPlayback}
          computerDelivery={computerDelivery}
          tweetId={tweetId}
          onTweetId={setTweetId}
          onResolveTweet={resolveTweet}
          manageName={manageName}
          onManageName={setManageName}
          manageBusy={manageBusy}
          manageError={manageError}
          onRenameRoom={renameRoom}
          confirmDestroy={confirmDestroy}
          onConfirmDestroy={setConfirmDestroy}
          onDestroyRoom={destroyRoom}
          chat={chat}
          onSendChat={onSendChat}
          onCaptureMarker={onCaptureMarker}
          onJumpToMarker={onJumpToMarker}
          chatConnected={roomState === 'connected'}
          ownClientId={clientIdRef.current}
          chatListRef={chatListRef}
          senderName={senderName}
          decryptFailures={decryptFailures}
          envelopeLog={envelopeLogRef.current}
        />
      </main>

      <StageQueueSheet
        stage={stage}
        stageNarrow={stageNarrow}
        queueSheetOpen={queueSheetOpen}
        onCloseQueueSheet={() => setQueueSheetOpen(false)}
        stageImmersive={stageImmersive}
        stagePanelsOpen={stagePanelsOpen}
        onCloseStagePanels={() => setStagePanelsOpen(false)}
        queuePanelNode={queuePanelNode}
        topicStripNode={topicStripNode}
      />

      {!isFullscreen && !theater && stageQueueBar ? (
        <nav className="mobile-tabbar feed-nav" aria-label="放映室操作">
          <button className="mobile-tab" onClick={() => { setQueueSheetOpen(false); openSideTab('discover'); }}><Icon name="search" size={18} />找片</button>
          <button className="mobile-tab" aria-expanded={queueSheetOpen} onClick={() => { setDrawerOpen(false); setQueueSheetOpen(v => !v); }}><Icon name="film" size={18} />待播 {Math.max(0, queue.length - queueCursor - 1)}</button>
          <button className="mobile-tab" disabled={roomState !== 'connected' || queueCursor < 0} onClick={() => {
            if (nextItem) queueNext();
            else { setQueueSheetOpen(false); setSideTab('discover'); setDrawerOpen(true); }
          }}><Icon name="chevron-up" size={18} />{nextItem ? '下一条' : '找下一条'}</button>
        </nav>
      ) : !isFullscreen && !theater ? (
        <MobileTabs
          active={sideTab}
          open={drawerOpen}
          onSelect={onSelectTab}
          role={role}
          favoriteCount={favorites.length}
          seenCount={seenHistory.length}
          followCount={follows.length}
          chatCount={chat.length}
        />
      ) : null}

      <RoomDialogs
        bulkOpen={bulkOpen}
        bulkBusy={bulkBusy}
        bulkLinks={bulkLinks}
        onBulkLinksChange={(value) => { setDialogError(''); setBulkLinks(value); }}
        onCloseBulk={() => setBulkOpen(false)}
        onSubmitBulk={addLinksToQueue}
        agentConnected={agentConnected}
        dialogError={dialogError}
        confirmation={confirmation}
        confirmBusy={confirmBusy}
        onCloseConfirmation={() => setConfirmation(null)}
        onConfirmAction={confirmQueueAction}
      />

      {toastMessage && !isFullscreen && !theater ? <FloatingToast message={toastMessage} /> : null}
    </div>
  );
}
