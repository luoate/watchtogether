// Recommendation domain: candidate batches, the request/accept protocol, and the
// per-room cooldown memory. Room owns the socket, the queue and the status line;
// this hook owns everything a candidate batch needs and is handed those pieces
// through its deps so it never reaches into Room's internals.

import { useEffect, useRef, useState } from 'react';
import {
  MSG,
  isValidItemId,
  RECOMMEND_REQUEST_TTL_MS,
  RECOMMEND_STARTER_LIMIT,
  siteSettings,
  planInitialSources,
  planRecommendationSources,
  prioritizeFavoriteAuthor,
  randomId,
} from '@wt/shared';
import { queueAdmission } from '../interaction.js';
import { insertQueue } from '../queue.js';
import { sanitizeItem, sanitizeRecommendationItems } from './sanitize.js';
import { createIntentClock } from '../room-sync.js';
import {
  acceptAgentSettings,
  acceptRecommendationAction,
  acceptRecommendationRequest,
  acceptRecommendationResult,
  acceptRecommendationSettings,
  createRecommendationState,
  failRecommendation,
  loadRecommendationMemory,
  recommendationCooldownBloom,
  recommendationRequestIdValid,
  recordRecommendationExposure,
  recordRecommendationRejection,
  saveRecommendationMemory,
} from '../recommendation-state.js';

export function useRecommendation(deps) {
  // Room rebuilds the dep bag every render; keep the latest one and let the
  // exported functions read through it at call time.
  const depsRef = useRef(deps);
  depsRef.current = deps;

  const [recommendation, setRecommendation] = useState(() => createRecommendationState());
  const recommendationRef = useRef(recommendation);
  recommendationRef.current = recommendation;

  const recommendPendingRef = useRef('');
  const recommendTimeoutRef = useRef(null);
  const recommendExpiryRef = useRef(null);
  const recommendAutoRef = useRef(null);
  const recommendInitialRef = useRef(null);
  const recommendQuickRef = useRef(null);
  const recommendAttemptsRef = useRef(new Set());
  const recommendOpsRef = useRef(new Set());
  const recommendExposureRef = useRef('');
  const recommendMemoryRef = useRef(null);
  if (recommendMemoryRef.current === null) {
    recommendMemoryRef.current = loadRecommendationMemory(deps.user.id, deps.roomId);
  }
  const recommendScopeRef = useRef(`${deps.user.id}:${deps.roomId}`);
  const recommendClockRef = useRef(null);

  const [exploreNextBusy, setExploreNextBusy] = useState(false);

  // The room's live tunables (from the computer's agent:settings broadcast).
  // Read at call time so every request and queue check sees the latest values.
  function roomSettings() {
    return siteSettings(recommendationRef.current.settings, depsRef.current.platformRef?.current);
  }

  // ── Lifecycle ─────────────────────────────────────────────────────────────

  useEffect(() => () => {
    clearTimeout(recommendTimeoutRef.current);
    clearTimeout(recommendExpiryRef.current);
  }, []);

  // Candidate batches and their cooldowns belong to one account in one room.
  // Switching either starts from a clean slate; history replay then rebuilds
  // only the batches that are still alive.
  useEffect(() => {
    const { user, roomId } = depsRef.current;
    const scope = `${user.id}:${roomId}`;
    if (recommendScopeRef.current === scope) return;
    recommendScopeRef.current = scope;
    recommendPendingRef.current = '';
    recommendAutoRef.current = null;
    recommendInitialRef.current = null;
    recommendQuickRef.current = null;
    setExploreNextBusy(false);
    recommendAttemptsRef.current.clear();
    recommendOpsRef.current.clear();
    recommendExposureRef.current = '';
    recommendClockRef.current = null;
    clearRecommendTimeout();
    clearTimeout(recommendExpiryRef.current);
    recommendExpiryRef.current = null;
    recommendMemoryRef.current = loadRecommendationMemory(user.id, roomId);
    commitRecommendation(createRecommendationState());
  }, [deps.user.id, deps.roomId]);

  // If the requesting tab leaves before the extension answers, peers would stay
  // on "正在找" forever. Other tabs expire legacy shared requests locally.
  useEffect(() => {
    clearTimeout(recommendExpiryRef.current);
    recommendExpiryRef.current = null;
    const state = recommendation;
    if (state.status !== 'loading' || !state.expiresAt) return undefined;
    if (state.requester === depsRef.current.clientIdRef.current) return undefined;
    const requestId = state.requestId;
    recommendExpiryRef.current = setTimeout(() => {
      recommendExpiryRef.current = null;
      const current = recommendationRef.current;
      if (current.status !== 'loading' || current.requestId !== requestId) return;
      if (current.expiresAt > Date.now()) return;
      updateRecommendation(latest => failRecommendation(
        latest,
        requestId,
        '推荐请求超时，可以重新换一批',
        { status: 'empty' },
      ));
    }, Math.max(0, state.expiresAt + 5_000 - Date.now()));
    return () => {
      clearTimeout(recommendExpiryRef.current);
      recommendExpiryRef.current = null;
    };
  }, [recommendation.status, recommendation.expiresAt, recommendation.requestId, recommendation.requester]);

  // Seeing the candidate list counts as an exposure. Merely receiving a batch
  // in a closed drawer does not, so the same items can still appear later.
  useEffect(() => {
    const { sideTab, drawerOpen } = depsRef.current;
    const state = recommendationRef.current;
    if (!state.items.length || !state.batchId || sideTab !== 'discover') return;
    if (window.innerWidth <= 1020 && !drawerOpen) return;
    const key = `${state.batchId}:${state.items.map(item => item.id).join(',')}`;
    if (recommendExposureRef.current === key) return;
    recommendExposureRef.current = key;
    saveRecommendationMemoryState(
      recordRecommendationExposure(recommendMemoryRef.current, state.items, Date.now()),
    );
  }, [recommendation.items, recommendation.batchId, deps.sideTab, deps.drawerOpen]);

  // ── Bookkeeping ───────────────────────────────────────────────────────────

  function recommendClock() {
    if (!recommendClockRef.current) {
      recommendClockRef.current = createIntentClock(depsRef.current.clientIdRef.current);
    }
    return recommendClockRef.current;
  }

  function commitRecommendation(next) {
    recommendationRef.current = next;
    setRecommendation(next);
    return next;
  }

  function updateRecommendation(updater) {
    const next = updater(recommendationRef.current);
    return next === recommendationRef.current ? next : commitRecommendation(next);
  }

  function clearRecommendTimeout() {
    if (recommendTimeoutRef.current) {
      clearTimeout(recommendTimeoutRef.current);
      recommendTimeoutRef.current = null;
    }
  }

  function beginRecommendRequest(request) {
    clearRecommendTimeout();
    recommendPendingRef.current = request.requestId;
    updateRecommendation(state => ({ ...state, pendingOrigin: request.origin }));
  }

  function finishRecommendRequest(requestId = '') {
    if (!requestId || recommendPendingRef.current === requestId) {
      recommendPendingRef.current = '';
      clearRecommendTimeout();
      updateRecommendation(state => state.pendingOrigin ? { ...state, pendingOrigin: '' } : state);
    }
    if (recommendAutoRef.current?.requestId === requestId) recommendAutoRef.current = null;
    if (recommendInitialRef.current?.requestId === requestId) recommendInitialRef.current = null;
    if (recommendQuickRef.current?.requestId === requestId) {
      recommendQuickRef.current = null;
      setExploreNextBusy(false);
    }
  }

  function recommendationRequestFields(seed) {
    const { seenRequestFields } = depsRef.current;
    return {
      ...seenRequestFields(),
      shuffleSeed: seed,
      cooldownBloom: recommendationCooldownBloom(recommendMemoryRef.current),
    };
  }

  function saveRecommendationMemoryState(memory) {
    const { user, roomId } = depsRef.current;
    recommendMemoryRef.current = memory;
    saveRecommendationMemory(user.id, roomId, memory);
  }

  // ── Requests ──────────────────────────────────────────────────────────────

  // One request in flight. The extension performs the upstream work; every
  // client receives the same encrypted batch and no client re-shuffles it.
  async function requestRecommendation({ origin = 'manual', mode = 'mixed' } = {}) {
    const {
      setStatus, searchPendingRef, agentConnectedRef, canRequestDiscovery,
      topicsRef, currentItemRef, sendEvent, user,
    } = depsRef.current;
    const automatic = origin === 'auto';
    if (automatic && (!depsRef.current.isSoloRoom || !recommendationRef.current.autoRefill)) return false;
    if (recommendPendingRef.current) {
      if (!automatic) setStatus('正在找一批推荐，请稍候');
      return false;
    }
    if (searchPendingRef.current) {
      if (!automatic) setStatus('正在搜索，等这批结果回来再推荐');
      return false;
    }
    if (!canRequestDiscovery()) return false;
    if (!agentConnectedRef.current) {
      setStatus(automatic ? '电脑端未连接，暂时不能自动补充' : '电脑端未连接，暂时无法获取推荐');
      return false;
    }

    const seed = Math.floor(Math.random() * 0x7fffffff);
    const settings = roomSettings();
    const platform = depsRef.current.platformRef?.current;
    const sources = mode === 'account' && settings.accountHomeSites?.includes(platform)
      ? [{ kind: 'account', platform, weight: 100 }]
      : planRecommendationSources({
      topics: topicsRef.current,
      currentItem: currentItemRef.current,
      favorites: depsRef.current.isSoloRoom ? depsRef.current.favorites : [],
      mode,
      seed,
      platform: depsRef.current.platformRef?.current || 'x',
      availableSites: settings.availableSites,
      weights: {
        interest: settings.mixedInterestWeight,
        related: settings.mixedRelatedWeight,
        explore: settings.mixedExploreWeight,
      },
    });
    if (!sources.length) {
      if (!automatic) setStatus('当前来源和推荐权重没有可用内容，可切换片源或试试「换口味」');
      return false;
    }
    const requestId = randomId(automatic ? 'rc-' : 'browse-');
    const batchId = randomId(automatic ? 'rb-' : 'browse-');
    const version = recommendClock().next();
    const now = Date.now();
    const request = {
      type: MSG.RECOMMEND_REQUEST,
      platform: depsRef.current.platformRef?.current,
      requestId,
      batchId,
      requester: depsRef.current.clientIdRef.current,
      version,
      origin: automatic ? 'auto' : 'manual',
      mode,
      sources,
      interestTopics: topicsRef.current,
      limit: automatic
        ? Math.min(settings.autoLimit, Math.max(1, settings.maxQueueItems - depsRef.current.queueRef.current.length))
        : settings.manualLimit,
      createdAt: now,
      expiresAt: now + RECOMMEND_REQUEST_TTL_MS,
      batchExpiresAt: now + settings.batchTtlMinutes * 60_000,
      userId: user.id,
      ...recommendationRequestFields(seed),
    };

    beginRecommendRequest(request);
    if (automatic) {
      recommendAutoRef.current = { requestId, batchId, mode, requester: depsRef.current.clientIdRef.current };
    } else {
      updateRecommendation(state => acceptRecommendationRequest(state, request, { now }));
      setStatus(mode === 'explore' ? '正在换一批不同口味的推荐…' : '正在找下一批推荐…');
    }

    const outcome = await sendEvent(request);
    if (recommendPendingRef.current !== requestId) return false;
    if (!outcome.ok) {
      finishRecommendRequest(requestId);
      if (automatic) setStatus(outcome.message);
      else updateRecommendation(state => failRecommendation(state, requestId, outcome.message));
      return false;
    }

    recommendTimeoutRef.current = setTimeout(() => {
      if (recommendPendingRef.current !== requestId) return;
      finishRecommendRequest(requestId);
      // Each queue position already has one automatic attempt. A later
      // position or explicit refresh can recover from a transient timeout.
      if (automatic) {
        setStatus('这次自动补片超时，可在找片面板重试');
      } else {
        updateRecommendation(state => failRecommendation(
          state,
          requestId,
          '电脑端未及时返回推荐，可检查连接后再换一批。',
        ));
        setStatus('推荐请求超时，可以重试');
      }
    }, RECOMMEND_REQUEST_TTL_MS + 5_000);
    return true;
  }

  // Playback-bar shortcut: ask for one pure-explore batch and place it directly
  // after the current video. The request never enters the shared candidate
  // panel, so an in-flight manual batch stays untouched, and only the client
  // that clicked inserts (everyone applies the resulting QUEUE_ADD in order).
  function requestExploreNext() {
    const {
      setStatus, searchPendingRef, queueRef, currentItemRef,
      canRequestDiscovery, agentConnectedRef, sendEvent,
    } = depsRef.current;
    if (exploreNextBusy) return;
    const current = currentItemRef.current;
    if (!current) {
      setStatus('先播放一条视频，才能把探索内容排到下一条');
      return;
    }
    if (recommendPendingRef.current) {
      setStatus('正在找推荐，请稍候');
      return;
    }
    if (searchPendingRef.current) {
      setStatus('正在搜索，等这批结果回来再探索');
      return;
    }
    const settings = roomSettings();
    if (queueRef.current.length >= settings.maxQueueItems) {
      setStatus('队列已满，先清理一些再加入');
      return;
    }
    if (!canRequestDiscovery()) return;
    if (!agentConnectedRef.current) {
      setStatus('电脑端未连接，暂时不能探索入列');
      return;
    }

    const seed = Math.floor(Math.random() * 0x7fffffff);
    const sources = planRecommendationSources({
      topics: [],
      currentItem: null,
      mode: 'explore',
      platform: depsRef.current.platformRef?.current || 'x',
      availableSites: settings.availableSites,
      seed,
    });
    const requestId = randomId('rc-');
    const batchId = randomId('rb-');
    const version = recommendClock().next();
    const now = Date.now();
    const request = {
      type: MSG.RECOMMEND_REQUEST,
      platform: depsRef.current.platformRef?.current,
      requestId,
      batchId,
      requester: depsRef.current.clientIdRef.current,
      version,
      origin: 'quick',
      mode: 'explore',
      sources,
      limit: settings.exploreNextLimit,
      createdAt: now,
      expiresAt: now + RECOMMEND_REQUEST_TTL_MS,
      batchExpiresAt: now + settings.batchTtlMinutes * 60_000,
      userId: depsRef.current.user.id,
      ...recommendationRequestFields(seed),
    };

    beginRecommendRequest(request);
    recommendQuickRef.current = {
      requestId,
      batchId,
      requester: depsRef.current.clientIdRef.current,
      afterItemId: current.id,
    };
    setExploreNextBusy(true);
    setStatus(`正在找 ${settings.exploreNextLimit} 条探索内容，排到下一条…`);

    void sendEvent(request).then((outcome) => {
      if (recommendPendingRef.current !== requestId) return;
      if (outcome.ok) return;
      finishRecommendRequest(requestId);
      depsRef.current.setStatus(outcome.message);
    });

    recommendTimeoutRef.current = setTimeout(() => {
      if (recommendPendingRef.current !== requestId) return;
      finishRecommendRequest(requestId);
      depsRef.current.setStatus('探索推荐超时，请稍后重试或更新电脑端');
    }, RECOMMEND_REQUEST_TTL_MS + 5_000);
  }

  // Local solo viewing takes a batch from the computer's prepared queue.
  // Saved keywords still supply the initial batch for older room flows.
  async function requestInitialQueue() {
    const {
      setStatus, setRequestFeedback, searchPendingRef, topicsRef,
      canRequestDiscovery, agentConnectedRef, sendEvent,
    } = depsRef.current;
    if (!canRequestDiscovery()) return false;
    if (!agentConnectedRef.current) {
      setStatus('电脑端未连接，暂时无法准备初始推荐');
      return false;
    }
    if (recommendPendingRef.current || searchPendingRef.current) {
      setStatus('正在准备初始推荐，请稍候');
      return false;
    }
    const seed = Math.floor(Math.random() * 0x7fffffff);
    const settings = roomSettings();
    const platform = depsRef.current.platformRef?.current;
    const starter = !depsRef.current.roomId && (platform === 'x' || platform === 'mixed');
    const sources = !topicsRef.current.length && settings.accountHomeSites?.includes(platform)
      ? [{ kind: 'account', platform, weight: 100 }]
      : planInitialSources({
      topics: topicsRef.current,
      seed,
      count: settings.initialTopics,
      favorites: depsRef.current.favorites,
      platform: depsRef.current.platformRef?.current || 'x',
      availableSites: settings.availableSites,
    });
    if (!starter && !sources.length) return false;

    const requestId = randomId('ri-');
    const batchId = randomId('rb-');
    const version = recommendClock().next();
    const now = Date.now();
    const request = {
      type: MSG.RECOMMEND_REQUEST,
      platform: depsRef.current.platformRef?.current,
      requestId,
      batchId,
      requester: depsRef.current.clientIdRef.current,
      version,
      origin: 'initial',
      starter,
      mode: 'mixed',
      sources,
      limit: starter ? RECOMMEND_STARTER_LIMIT : settings.initialTopics * settings.initialPerTopic,
      createdAt: now,
      expiresAt: now + RECOMMEND_REQUEST_TTL_MS,
      batchExpiresAt: now + settings.batchTtlMinutes * 60_000,
      userId: depsRef.current.user.id,
      ...recommendationRequestFields(seed),
    };

    beginRecommendRequest(request);
    recommendInitialRef.current = {
      requestId,
      batchId,
      starter,
      requester: depsRef.current.clientIdRef.current,
    };
    setStatus('正在通过电脑端获取首批视频…');
    setRequestFeedback({ message: '正在获取首批视频…', retry: false });

    const outcome = await sendEvent(request);
    if (recommendPendingRef.current !== requestId) return false;
    if (!outcome.ok) {
      finishRecommendRequest(requestId);
      setRequestFeedback(null);
      setStatus(outcome.message);
      return false;
    }

    recommendTimeoutRef.current = setTimeout(() => {
      if (recommendPendingRef.current !== requestId) return;
      finishRecommendRequest(requestId);
      depsRef.current.setRequestFeedback(null);
      depsRef.current.setStatus('电脑端没有及时返回初始推荐，可用关键词手动搜索，或更新电脑端');
    }, RECOMMEND_REQUEST_TTL_MS + 5_000);
    return true;
  }

  // ── Incoming events ───────────────────────────────────────────────────────

  function handleRecommendRequestEvent(event) {
    if (!recommendationRequestIdValid(event.requestId) || !recommendationRequestIdValid(event.batchId)) return;
    recommendClock().observe(event.version);
    if (event.origin !== 'manual' || event.requestId.startsWith('browse-')) return;
    if (event.requester === depsRef.current.clientIdRef.current) return;
    if (Date.now() >= Number(event.expiresAt)) return;
    updateRecommendation(state => acceptRecommendationRequest(state, event, { now: Date.now() }));
  }

  function handleRecommendItemsEvent(event) {
    const {
      setStatus, setRequestFeedback, queueRef, queueCursorRef, currentItemRef,
      sendEvent, replayingRef,
    } = depsRef.current;
    if (!recommendationRequestIdValid(event.requestId) || !recommendationRequestIdValid(event.batchId)) return;
    recommendClock().observe(event.version);

    const settings = event.platform ? siteSettings(recommendationRef.current.settings, event.platform) : roomSettings();
    const quick = recommendQuickRef.current;
    if (quick && quick.requestId === event.requestId && quick.batchId === event.batchId) {
      finishRecommendRequest(event.requestId);
      if (replayingRef.current || quick.requester !== depsRef.current.clientIdRef.current) return;
      const current = currentItemRef.current;
      if (!current) {
        setStatus('当前没有播放中的视频，跳过这次探索入列');
        return;
      }
      const items = sanitizeRecommendationItems(event.items, settings.exploreNextLimit)
        .filter(item => queueAdmission(queueRef.current, item.id, settings.maxQueueItems) === 'ready');
      const accepted = insertQueue(queueRef.current, items, current.id, settings.maxQueueItems).accepted;
      if (!accepted.length) {
        setStatus('没有找到新的探索内容，稍后再试');
        return;
      }
      // Insert after the current item, not at the tail, so the batch plays
      // next. The playing element and its position are untouched.
      void sendEvent({
        type: MSG.QUEUE_ADD,
        items: accepted,
        afterItemId: current.id,
      }).then((outcome) => {
        depsRef.current.setStatus(outcome.ok
          ? `已把 ${accepted.length} 条探索内容排到下一条`
          : outcome.message);
      });
      return;
    }

    const initial = recommendInitialRef.current;
    if (initial && initial.requestId === event.requestId && initial.batchId === event.batchId) {
      finishRecommendRequest(event.requestId);
      setRequestFeedback(null);
      if (!depsRef.current.isSoloRoom || replayingRef.current || initial.requester !== depsRef.current.clientIdRef.current) return;
      if (queueRef.current.length || currentItemRef.current) {
        setStatus('房间已经有队列了，跳过这次初始推荐');
        return;
      }
      const limit = initial.starter ? RECOMMEND_STARTER_LIMIT : settings.initialTopics * settings.initialPerTopic;
      const items = sanitizeRecommendationItems(event.items, limit)
        .filter(item => queueAdmission(queueRef.current, item.id, settings.maxQueueItems) === 'ready');
      if (!items.length) {
        setStatus('电脑端暂时没有准备好的新视频，可以打开「找片」选择视频');
        return;
      }
      void sendEvent({
        type: MSG.QUEUE_ADD,
        items,
        selectItemId: items[0].id,
      }).then((outcome) => {
        depsRef.current.setStatus(outcome.ok
          ? `已把 ${items.length} 条初始推荐加入队列`
          : outcome.message);
      });
      return;
    }

    const auto = recommendAutoRef.current;
    if (auto && auto.requestId === event.requestId && auto.batchId === event.batchId) {
      finishRecommendRequest(event.requestId);
      if (replayingRef.current || auto.requester !== depsRef.current.clientIdRef.current) return;
      if (!depsRef.current.isSoloRoom || !recommendationRef.current.autoRefill) return;
      const remaining = queueRef.current.length - queueCursorRef.current - 1;
      if (remaining > settings.autoQueueThreshold || queueRef.current.length >= settings.maxQueueItems) {
        setStatus('队列已经变化，跳过这次自动补充');
        return;
      }
      const items = sanitizeRecommendationItems(event.items, settings.autoLimit)
        .filter(item => queueAdmission(queueRef.current, item.id, settings.maxQueueItems) === 'ready');
      if (!items.length) {
        setStatus('自动推荐没有找到新的可播放内容');
        return;
      }
      const ranked = auto.mode === 'mixed' ? prioritizeFavoriteAuthor(items, depsRef.current.favorites) : items;
      void sendEvent({ type: MSG.QUEUE_ADD, items: ranked }).then(outcome => {
        depsRef.current.setStatus(outcome.ok
          ? `已自动补充 ${items.length} 条推荐到队尾`
          : outcome.message);
      });
      return;
    }

    if (event.origin !== 'manual') return;
    const isRequester = recommendPendingRef.current === event.requestId;
    if (event.requestId.startsWith('browse-') && !isRequester) return;
    if (isRequester) finishRecommendRequest(event.requestId);
    const items = sanitizeRecommendationItems(event.items, settings.manualLimit);
    const state = recommendationRef.current;
    const ranked = isRequester && depsRef.current.isSoloRoom && state.mode === 'mixed'
      ? prioritizeFavoriteAuthor(items, depsRef.current.favorites) : items;
    const next = acceptRecommendationResult(state, event, ranked, { now: Date.now() });
    if (next === recommendationRef.current) return;
    commitRecommendation(next);
    if (next.status === 'empty') {
      setStatus(event.failures?.length
        ? `这批推荐没有新内容：${event.failures[0].message}`
        : '这批推荐没有新的可播放内容，换一批试试');

    } else {
      setStatus(`已收到 ${next.items.length} 条候选，点「加入待播」选片`);
    }
  }

  // Shared by the local click and by remote envelopes. The click goes through
  // this first (with the same opId the echo carries), so the room reacts at
  // once and a slow or failed round trip cannot leave the local versions ahead
  // of its own queue.
  function applyRecommendAction(event, { serverTime, senderId, quiet = false }) {
    const {
      setStatus, queueRef, currentItemRef, showItem, commitQueue, isSoloRoom,
    } = depsRef.current;
    const batchId = String(event.batchId || '');

    if (event.action === 'accept-all') {
      const settings = roomSettings();
      const candidates = sanitizeRecommendationItems(event.items, settings.manualLimit)
        .filter(item => queueAdmission(queueRef.current, item.id, settings.maxQueueItems) === 'ready');
      if (!candidates.length) {
        if (!quiet) setStatus('这些候选都已在队列里，或队列已满');
        return;
      }
      const result = insertQueue(queueRef.current, candidates, '', settings.maxQueueItems);
      if (!result.added) {
        if (!quiet) setStatus('队列已满，先清理一些再加入');
        return;
      }
      let next = recommendationRef.current;
      for (const item of result.accepted) {
        next = acceptRecommendationAction(next, { batchId, itemId: item.id });
      }
      if (next !== recommendationRef.current) commitRecommendation(next);
      const hadCurrent = Boolean(currentItemRef.current);
      if (!hadCurrent) {
        const index = result.items.findIndex(entry => entry.id === result.accepted[0].id);
        showItem(result.items, index, {
          paused: true,
          anchorServerMs: serverTime,
          updatedBy: senderId,
        });
      } else {
        // Tail-only: the playing item, its cursor and its position never move.
        commitQueue(result.items);
      }
      if (!quiet) setStatus(`已把 ${result.added} 条候选加入${hadCurrent ? '队尾' : '队列'}`);
      return;
    }

    const itemId = String(event.itemId || '');
    if (!itemId) return;
    const removeCandidate = () => {
      const next = acceptRecommendationAction(recommendationRef.current, { batchId, itemId });
      if (next !== recommendationRef.current) commitRecommendation(next);
    };

    if (event.action === 'reject') {
      // The batch is room-shared, so a room rejection is remembered in every
      // member's own cooldown list. Otherwise the next person's request could
      // bring back an item the room already hid.
      const rejected = sanitizeItem(event.item);
      if (rejected && rejected.id === itemId) {
        saveRecommendationMemoryState(
          recordRecommendationRejection(recommendMemoryRef.current, rejected, Date.now()),
        );
      }
      removeCandidate();
      if (!quiet) setStatus(isSoloRoom ? '已隐藏这条推荐' : '已为房间隐藏这条推荐');
      return;
    }
    if (event.action !== 'accept') return;

    const item = sanitizeItem(event.item);
    if (!item || item.id !== itemId) return;
    const admission = queueAdmission(queueRef.current, item.id, roomSettings().maxQueueItems);
    if (admission !== 'ready') {
      removeCandidate();
      if (!quiet) setStatus(admission === 'duplicate' ? '这条已经在队列里了' : '队列已满，先清理一些再加入');
      return;
    }
    const placement = event.placement === 'tail' ? 'tail' : 'next';
    const afterItemId = isValidItemId(event.afterItemId)
      ? String(event.afterItemId)
      : (currentItemRef.current?.id || '');
    const result = placement === 'tail'
      ? insertQueue(queueRef.current, [item], '', roomSettings().maxQueueItems)
      : insertQueue(queueRef.current, [item], afterItemId, roomSettings().maxQueueItems);
    if (!result.added) {
      removeCandidate();
      if (!quiet) setStatus('队列已满，先清理一些再加入');
      return;
    }
    const index = result.items.findIndex(entry => entry.id === item.id);
    if (placement === 'next' || !currentItemRef.current) {
      showItem(result.items, index, {
        paused: true,
        anchorServerMs: serverTime,
        updatedBy: senderId,
      });
      if (!quiet) setStatus(placement === 'next'
        ? `已把 @${item.handle || item.id} 排到下一条，保持暂停`
        : `已加入队列：@${item.handle || item.id}`);
    } else {
      commitQueue(result.items);
      if (!quiet) setStatus(`已加入队列：@${item.handle || item.id}（共 ${result.items.length} 条）`);
    }
    removeCandidate();
  }

  function handleRecommendActionEvent(event, envelope) {
    const opId = String(event.opId || '');
    if (!recommendationRequestIdValid(opId) || recommendOpsRef.current.has(opId)) return;
    recommendOpsRef.current.add(opId);
    if (recommendOpsRef.current.size > 200) {
      recommendOpsRef.current.delete(recommendOpsRef.current.values().next().value);
    }
    applyRecommendAction(event, {
      serverTime: envelope.serverTime,
      senderId: envelope.senderId,
      quiet: depsRef.current.replayingRef.current,
    });
  }

  function handleRecommendSettingsEvent(event) {
    recommendClock().observe(event.version);
    updateRecommendation(state => acceptRecommendationSettings(state, event));
  }

  // The room's computer publishes the account's saved tunables. Every member
  // applies them so queue caps, batch sizes and prefetch stay in lockstep.
  function handleAgentSettingsEvent(event) {
    updateRecommendation(state => acceptAgentSettings(state, event));
  }

  // ── Local actions ─────────────────────────────────────────────────────────

  function recommendCandidateAction(item, action, placement = 'next') {
    const {
      setStatus, stampIntent, sendEvent, serverNow, queueRef, currentItemRef,
    } = depsRef.current;
    if (!item) return;
    const batchId = recommendationRef.current.batchId;
    if (!batchId) return;
    if (action === 'reject' && batchId.startsWith('browse-')) {
      saveRecommendationMemoryState(recordRecommendationRejection(recommendMemoryRef.current, item, Date.now()));
      updateRecommendation(state => acceptRecommendationAction(state, { batchId, itemId: item.id }));
      setStatus('已隐藏这条推荐');
      return;
    }
    if (action === 'accept') {
      const admission = queueAdmission(queueRef.current, item.id, roomSettings().maxQueueItems);
      if (admission !== 'ready') {
        setStatus(admission === 'duplicate' ? '这条已经在队列里了' : '队列已满，先清理一些再加入');
        return;
      }
    }
    // Stamp, apply and remember the operation before the encrypted round trip,
    // exactly like a queue jump: the click is immediate, the echoed event is
    // deduplicated by opId, and a failed send cannot advance local versions
    // while leaving the local queue untouched.
    const event = stampIntent({
      type: MSG.RECOMMEND_ACTION,
      action,
      opId: randomId('ro-'),
      batchId,
      itemId: item.id,
      placement: action === 'accept' ? (placement === 'tail' ? 'tail' : 'next') : undefined,
      afterItemId: action === 'accept' ? (currentItemRef.current?.id || '') : undefined,
      // Both actions carry the item: accept needs it to queue, reject needs its
      // media key so every member records the same cooldown.
      item,
    });
    recommendOpsRef.current.add(event.opId);
    if (recommendOpsRef.current.size > 200) {
      recommendOpsRef.current.delete(recommendOpsRef.current.values().next().value);
    }
    applyRecommendAction(event, {
      serverTime: serverNow(),
      senderId: depsRef.current.clientIdRef.current,
    });
    void sendEvent(event);
  }

  // One click adds every remaining candidate. Sending a single event keeps the
  // shared batch and every viewer's queue identical without six round trips.
  function acceptAllCandidates() {
    const { setStatus, stampIntent, sendEvent, serverNow, queueRef } = depsRef.current;
    const batchId = recommendationRef.current.batchId;
    if (!batchId) return;
    const settings = roomSettings();
    const candidates = sanitizeRecommendationItems(
      recommendationRef.current.items,
      settings.manualLimit,
    ).filter(item => queueAdmission(queueRef.current, item.id, settings.maxQueueItems) === 'ready');
    if (!candidates.length) {
      setStatus('这批候选都已在队列里，或队列已满');
      return;
    }
    const event = stampIntent({
      type: MSG.RECOMMEND_ACTION,
      action: 'accept-all',
      opId: randomId('ro-'),
      batchId,
      placement: 'tail',
      items: candidates,
    });
    recommendOpsRef.current.add(event.opId);
    if (recommendOpsRef.current.size > 200) {
      recommendOpsRef.current.delete(recommendOpsRef.current.values().next().value);
    }
    applyRecommendAction(event, {
      serverTime: serverNow(),
      senderId: depsRef.current.clientIdRef.current,
    });
    void sendEvent(event);
  }

  function toggleAutoRefill(checked) {
    const next = typeof checked === 'boolean' ? checked : !recommendationRef.current.autoRefill;
    const event = {
      type: MSG.RECOMMEND_SETTINGS,
      autoRefill: next,
      version: recommendClock().next(),
    };
    updateRecommendation(state => acceptRecommendationSettings(state, event));
    void depsRef.current.sendEvent(event).then(outcome => {
      if (!outcome.ok) depsRef.current.setStatus(`自动补充设置未同步：${outcome.message}`);
    });
  }

  return {
    recommendation,
    recommendationRef,
    recommendPendingRef,
    recommendAttemptsRef,
    exploreNextBusy,
    requestRecommendation,
    requestExploreNext,
    requestInitialQueue,
    handleRecommendRequestEvent,
    handleRecommendItemsEvent,
    handleRecommendActionEvent,
    handleRecommendSettingsEvent,
    handleAgentSettingsEvent,
    recommendCandidateAction,
    acceptAllCandidates,
    toggleAutoRefill,
  };
}
