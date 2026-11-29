// Discovery domain: x.com search requests, the seen-set bookkeeping that keeps
// recommendations from repeating, and the auto-feed gate both share.
// Room keeps the socket, queue and status line; the hook is handed them.
import { useEffect, useRef, useState } from 'react';
import {
  EXPLORE_TOPICS,
  MSG,
  buildSeenBloom,
  isValidItemId,
  randomId,
  seenExclusionIds,
} from '@wt/shared';
import { MAX_SEARCH_QUERY } from './sanitize.js';
import { normalizeTopic } from '../topics.js';
import { persistUserSeen, rememberItems } from '../seen.js';

const SEARCH_TIMEOUT_MS = 45_000;

export function useDiscovery(deps) {
  const depsRef = useRef(deps);
  depsRef.current = deps;

  const [searchQuery, setSearchQuery] = useState('');
  const [searchBusy, setSearchBusy] = useState(false);
  const [requestFeedback, setRequestFeedback] = useState(null);
  const lastDiscoveryRef = useRef(null);
  const searchRequestIdRef = useRef('');
  const searchPendingRef = useRef(false);
  const searchTimeoutRef = useRef(null);
  const seenBroadcastTimerRef = useRef(null);
  const discoveryRequestsRef = useRef(new Set());
  const ignoredDiscoveryRef = useRef(new Set());

  useEffect(() => () => {
    clearTimeout(searchTimeoutRef.current);
    searchRequestIdRef.current = '';
    if (seenBroadcastTimerRef.current) clearTimeout(seenBroadcastTimerRef.current);
  }, []);

  function seenRequestFields() {
    const { user, userSeenRef, peerSeenRef, queueRef } = depsRef.current;
    const excludeIds = seenExclusionIds(userSeenRef.current, queueRef.current.map(item => item.id));
    const ownBloom = buildSeenBloom(userSeenRef.current).toBase64();
    const excludeFilters = [ownBloom];
    for (const filter of peerSeenRef.current.values()) {
      const encoded = filter.toBase64();
      if (!excludeFilters.includes(encoded)) excludeFilters.push(encoded);
    }
    return {
      excludeIds,
      excludeFilters,
      userId: user.id,
      shuffleSeed: Math.floor(Math.random() * 0x7fffffff),
    };
  }

  function broadcastSeenState() {
    const { user, socketRef, cipherRef, roomClosedRef, sendEvent, userSeenRef } = depsRef.current;
    if (!socketRef.current?.connected || !cipherRef.current || roomClosedRef.current) return;
    const bloom = buildSeenBloom(userSeenRef.current);
    sendEvent({
      type: MSG.SEEN_STATE,
      userId: user.id,
      bloom: bloom.toBase64(),
      count: userSeenRef.current.size,
    });
  }

  function scheduleSeenBroadcast(delay = 1200) {
    if (seenBroadcastTimerRef.current) clearTimeout(seenBroadcastTimerRef.current);
    seenBroadcastTimerRef.current = setTimeout(() => {
      seenBroadcastTimerRef.current = null;
      broadcastSeenState();
    }, delay);
  }

  function saveSeenHistory(item) {
    const { user, userSeenRef, setSeenRevision, recordSeenItem } = depsRef.current;
    persistUserSeen(user.id, userSeenRef.current);
    setSeenRevision((revision) => revision + 1);
    scheduleSeenBroadcast(1200);
    if (item) recordSeenItem?.(item);
  }

  // A video is "seen" only after one second of real playback. timeupdate fires
  // while the element is playing, so a paused room, a seek or a stall does not
  // count; an item that was queued but never watched stays eligible to be
  // recommended again once it leaves the queue.
  function notePlaybackProgress(video) {
    const { currentItemRef, watchProgressRef, userSeenRef } = depsRef.current;
    const item = currentItemRef.current;
    if (!item) return;
    let state = watchProgressRef.current;
    if (state.itemId !== item.id) {
      state = { itemId: item.id, ms: 0, lastAt: 0, lastPosition: 0, done: false };
      watchProgressRef.current = state;
    }
    if (state.done) return;
    if (video.paused || video.seeking || video.readyState < 2) {
      state.lastAt = 0;
      return;
    }
    const now = performance.now();
    const position = video.currentTime;
    // Count only time represented by actual media progress. This avoids
    // counting a long stall, background-tab delay, or seek as watched time.
    if (state.lastAt && position >= state.lastPosition) {
      const elapsed = Math.min(now - state.lastAt, 1000);
      const advanced = (position - state.lastPosition) * 1000;
      state.ms += Math.min(elapsed, advanced);
    }
    state.lastAt = now;
    state.lastPosition = position;
    if (state.ms < 1000) return;
    state.done = true;
    // Discovery de-duplication and watch history serve different purposes:
    // a queued item may already be marked seen before it is actually played.
    // Always record the first second of real playback in history.
    rememberItems(userSeenRef.current, [item]);
    saveSeenHistory(item);
  }

  function canRequestDiscovery() {
    const { cipherRef, socketRef, roomClosedRef, setStatus } = depsRef.current;
    if (cipherRef.current && socketRef.current?.connected && !roomClosedRef.current) return true;
    const message = '尚未连接房间，请恢复连接后重试';
    setStatus(message);
    setRequestFeedback({ message, retry: Boolean(lastDiscoveryRef.current) });
    return false;
  }

  function retryDiscovery() {
    const last = lastDiscoveryRef.current;
    if (!last || last.kind !== 'search' || searchPendingRef.current) return;
    requestSearch(last.options);
  }

  function clearSearchPending() {
    if (searchTimeoutRef.current) {
      clearTimeout(searchTimeoutRef.current);
      searchTimeoutRef.current = null;
    }
    searchPendingRef.current = false;
    searchRequestIdRef.current = '';
    setSearchBusy(false);
  }

  async function requestSearch({
    query,
    autoPlay = false,
    insertAfterId = '',
    platform = 'x',
  } = {}) {
    const { setStatus, agentConnectedRef, currentItemRef, sendEvent, platformRef } = depsRef.current;
    if (!canRequestDiscovery()) return;
    const text = String(query || '')
      .replace(/[\u0000-\u001f\u007f]/g, ' ')
      .trim()
      .slice(0, MAX_SEARCH_QUERY);
    if (!text) {
      setStatus('先输入一个关键词，或点“随便看看”');
      return;
    }
    if (!agentConnectedRef.current) {
      setStatus('电脑端扩展未连接，无法搜索视频');
      return;
    }
    if (searchPendingRef.current) {
      setStatus('正在搜索，请稍候');
      return;
    }
    searchPendingRef.current = true;
    setSearchBusy(true);
    const current = currentItemRef.current;
    const rawPlatform = platform === 'youtube' || platform === 'mixed'
      ? platform
      : platformRef?.current;
    const source = rawPlatform === 'youtube'
      ? 'youtube'
      : rawPlatform === 'mixed'
        ? 'mixed'
        : 'x';
    const anchorId = isValidItemId(String(insertAfterId || ''))
      ? String(insertAfterId)
      : current?.id || '';
    const requestId = randomId('q-');
    searchRequestIdRef.current = requestId;
    lastDiscoveryRef.current = { kind: 'search', options: { query: text, autoPlay: false, insertAfterId: anchorId, platform: source } };
    setRequestFeedback({ message: `等待电脑端搜索“${text}”…`, retry: false });
    const outcome = await sendEvent({
      type: MSG.SEARCH_REQUEST,
      requestId,
      query: text,
      platform: source,
      ...seenRequestFields(),
      insertAfterId: anchorId,
      autoPlay: Boolean(autoPlay),
    });
    if (searchRequestIdRef.current !== requestId) return;
    if (!outcome.ok) {
      clearSearchPending();
      setRequestFeedback({ message: outcome.message, retry: true });
      return;
    }
    setStatus(source === 'youtube'
      ? `正在通过电脑端在 YouTube 搜索“${text}”`
      : source === 'mixed'
        ? `正在通过电脑端在 X 与 YouTube 混合搜索“${text}”`
        : `正在通过电脑端在 x.com 搜索“${text}”`);
    clearTimeout(searchTimeoutRef.current);
    searchTimeoutRef.current = setTimeout(() => {
      if (searchRequestIdRef.current !== requestId) return;
      searchTimeoutRef.current = null;
      searchPendingRef.current = false;
      searchRequestIdRef.current = '';
      setSearchBusy(false);
      setRequestFeedback({ message: '搜索请求超时，可检查电脑端后重试', retry: true });
      setStatus(
        '电脑端 45 秒内没有返回搜索结果。请确认 Chrome 里已登录 x.com，'
        + '刷新该标签页后再试；扩展弹窗里有最近搜索错误。',
      );
    }, SEARCH_TIMEOUT_MS);
  }

  function randomSearch() {
    const customTopics = depsRef.current.settingsRef?.current?.exploreTopics;
    const pool = Array.isArray(customTopics) && customTopics.length > 0
      ? customTopics
      : EXPLORE_TOPICS;
    const topic = pool[Math.floor(Math.random() * pool.length)];
    setSearchQuery(topic);
    requestSearch({
      query: topic,
      autoPlay: !depsRef.current.currentItemRef.current,
      platform: depsRef.current.platformRef?.current || 'x',
    });
  }

  function searchTopic(topic) {
    const text = normalizeTopic(topic);
    if (!text) return;
    setSearchQuery(text);
    const current = depsRef.current.currentItemRef.current;
    requestSearch({
      query: text,
      autoPlay: !current,
      insertAfterId: current?.id || '',
      platform: depsRef.current.platformRef?.current || 'x',
    });
  }

  return {
    searchQuery,
    setSearchQuery,
    searchBusy,
    requestFeedback,
    setRequestFeedback,
    searchPendingRef,
    searchRequestIdRef,
    discoveryRequestsRef,
    ignoredDiscoveryRef,
    seenRequestFields,
    scheduleSeenBroadcast,
    notePlaybackProgress,
    canRequestDiscovery,
    retryDiscovery,
    clearSearchPending,
    requestSearch,
    randomSearch,
    searchTopic,
  };
}
