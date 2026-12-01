// Network message dispatch for the Room component.
// Each handler is a pure reader + returns at most one side-effect closure.
// App.jsx owns all React state; handlers never hold useState setters.

import { editQueue, insertNext, insertQueue, moveToFront } from '../queue.js';
import { sanitizeItem, sanitizeItems, mergeQueue, replaceQueueItems } from './sanitize.js';
import { MAX_SEARCH_QUERY } from './constants.js';
import { parseItemId } from '@wt/shared';

// ─── Per-type handlers ─────────────────────────────────────────────────────────

function handleChat(event, envelope, { dedupeKey, setChat }) {
  // Already deduped by the caller; the bloom state is managed upstream.
  const text = String(event.text || '').replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 500);
  if (!text) return null;
  const mark = event.marker;
  const item = typeof mark?.itemId === 'string' && parseItemId(mark.itemId);
  const marker = item && Number.isSafeInteger(mark.positionMs) && mark.positionMs >= 0
    ? { itemId: item.id, positionMs: mark.positionMs } : null;
  return () => setChat(prev => [
    ...prev.slice(-199),
    { key: dedupeKey, senderId: envelope.senderId, text, marker, at: envelope.serverTime },
  ]);
}

function handleItem(event, envelope, ctx) {
  const { queueRef, queueCursorRef, showItem, commitQueue, setStatus, onReresolvedItem } = ctx;
  const item = sanitizeItem(event.item);
  if (!item) return () => setStatus('电脑端返回了无效的视频源');
  // A re-resolved item (mode: 'replace') carries fresh CDN URLs that must
  // overwrite the dead ones already in the queue; mergeQueue would drop it.
  const mode = event.mode === 'append' ? 'append' : 'play';
  const items = event.mode === 'replace'
    ? replaceQueueItems(queueRef.current, [item], ctx.maxQueueItems)
    : mergeQueue(queueRef.current, [item], ctx.maxQueueItems);
  const index = items.findIndex(entry => entry.id === item.id);
  const title = item.handle ? '@' + item.handle : item.text || item.id;
  const shouldSelect = event.mode === 'replace' || mode === 'play' || queueCursorRef.current < 0;
  if (shouldSelect) {
    showItem(items, index, { paused: true, anchorServerMs: envelope.serverTime, updatedBy: envelope.senderId });
    if (event.mode === 'replace' && typeof onReresolvedItem === 'function') {
      return () => {
        onReresolvedItem(item);
        setStatus(`直链已刷新：@${item.handle || 'unknown'}`);
      };
    }
    return () => setStatus(`已载入 ${title}`);
  }
  return () => {
    commitQueue(items);
    if (event.mode === 'replace' && typeof onReresolvedItem === 'function') {
      onReresolvedItem(item);
    }
    setStatus(`已加入队列：${title}（共 ${items.length} 条）`);
  };
}

function handleQueueAdd(event, envelope, ctx) {
  const { queueRef, queueCursorRef, showItem, commitQueue } = ctx;
  const incoming = sanitizeItems(event.items);
  if (!incoming.length) return null;
  const afterItemId = typeof event.afterItemId === 'string' ? event.afterItemId : '';
  // A deferred invitation replays an already admitted queue before the
  // computer's site settings arrive. Restore up to the supported hard cap.
  const limit = ctx.replayingRef.current && envelope.senderId.startsWith('invite-') ? 200 : ctx.maxQueueItems;
  const items = afterItemId
    ? insertQueue(queueRef.current, incoming, afterItemId, ctx.maxQueueItems).items
    : mergeQueue(queueRef.current, incoming, limit);
  let index = queueCursorRef.current;
  if (index < 0) index = 0;
  if (typeof event.selectItemId === 'string') {
    const found = items.findIndex(entry => entry.id === event.selectItemId);
    if (found >= 0) index = found;
  }
  return () => {
    if (index !== queueCursorRef.current) {
      showItem(items, index, { paused: true, anchorServerMs: envelope.serverTime, updatedBy: envelope.senderId });
    } else {
      commitQueue(items);
    }
  };
}

function handleQueueSet(event, envelope, ctx) {
  const { queueRef, showItem, autoFeedSuppressedItemRef, setStatus } = ctx;
  const incoming = sanitizeItems(event.items, 100);
  if (!incoming.length) return null;
  const selectItemId = typeof event.selectItemId === 'string' ? event.selectItemId : '';
  let index = incoming.findIndex(item => item.id === selectItemId);
  if (index < 0) index = 0;
  autoFeedSuppressedItemRef.current = '';
  return () => {
    showItem(incoming, index, { paused: true, anchorServerMs: envelope.serverTime, updatedBy: envelope.senderId });
    setStatus(`收藏已载入队列：${incoming.length} 条`);
  };
}

function handleSearchRequest(event, ctx) {
  if (event.requestId) ctx.discoveryRequestsRef.current.add(event.requestId);
  return null;
}

function handleQueueEdit(event, envelope, ctx) {
  const {
    currentItemRef, queueRef, autoFeedSuppressedItemRef, playbackRef,
    videoRef, showItem, commitQueue, setQueueCursor, setStatus,
    setPositionMs, setDuration, clearSearchPending, setRequestFeedback,
  } = ctx;
  const currentId = currentItemRef.current?.id || '';
  const result = editQueue(queueRef.current, currentId, event);
  if (event.action === 'clear-pending') {
    for (const id of ctx.discoveryRequestsRef.current) ctx.ignoredDiscoveryRef.current.add(id);
    ctx.discoveryRequestsRef.current.clear();
    clearSearchPending();
    setRequestFeedback(null);
  }
  autoFeedSuppressedItemRef.current = currentId;
  return () => {
    if (!result.items.length) {
      videoRef.current?.pause();
      commitQueue([]);
      setQueueCursor(-1);
      currentItemRef.current = null;
      playbackRef.current = null;
      ctx.setCurrentItem(null);
      ctx.setPlayback(null);
      setPositionMs(0);
      setDuration(0);
    } else if (result.items[result.index]?.id !== currentId) {
      showItem(result.items, result.index, {
        paused: Boolean(playbackRef.current?.paused),
        anchorServerMs: envelope.serverTime,
        updatedBy: envelope.senderId,
      });
    } else {
      commitQueue(result.items);
      setQueueCursor(result.index);
    }
    setStatus(ctx.isSoloRoom ? '队列已更新' : '队列已更新，已同步到所有设备');
  };
}

// Walk one step along the list by id instead of by array slot. A client that
// missed an event still holds the item it was on, so it can follow the named
// target; a client already past fromItemId (its own echo, a duplicate) ignores
// the event rather than jumping backwards.
export function followCursor(items, index, event, step) {
  if (!items[index]) return -1;
  const from = event.fromItemId ? items.findIndex(entry => entry.id === event.fromItemId) : index;
  if (from < 0) return -1;
  const missed = step > 0 ? from > index : from < index;
  if (missed) {
    if (!event.toItemId) return -1;
    const target = items.findIndex(entry => entry.id === event.toItemId);
    if (target < 0) return -1;
    return step > 0 ? (target > index ? target : -1) : (target < index ? target : -1);
  }
  if (from !== index) return -1;
  const target = index + step;
  if (target < 0 || target >= items.length) return -1;
  if (event.toItemId && items[target].id !== event.toItemId) return -1;
  return target;
}

function handleQueueNext(event, envelope, ctx) {
  const { queueRef, queueCursorRef, showItem } = ctx;
  const items = queueRef.current;
  const target = followCursor(items, queueCursorRef.current, event, 1);
  if (target < 0) return null;
  return () => showItem(items, target, {
    paused: Boolean(event.paused),
    anchorServerMs: envelope.serverTime,
    updatedBy: envelope.senderId,
  });
}

function handleQueuePrev(event, envelope, ctx) {
  const { queueRef, queueCursorRef, showItem } = ctx;
  const items = queueRef.current;
  const target = followCursor(items, queueCursorRef.current, event, -1);
  if (target < 0) return null;
  return () => showItem(items, target, {
    paused: Boolean(event.paused),
    anchorServerMs: envelope.serverTime,
    updatedBy: envelope.senderId,
  });
}

function handleQueueJump(event, envelope, ctx) {
  const { queueRef, queueCursorRef, showItem } = ctx;
  const items = queueRef.current;
  const move = event.moveToFront === true && typeof event.toItemId === 'string';
  const byId = typeof event.toItemId === 'string' && event.toItemId;
  let targetIndex;
  if (byId) {
    targetIndex = items.findIndex(entry => entry.id === event.toItemId);
  } else {
    const index = Number(event.index);
    if (!Number.isInteger(index) || index < 0 || index >= items.length) return null;
    targetIndex = index;
  }
  if (targetIndex < 0) return null;
  // A jump carries its own target, so a stale one is filtered by its version
  // clock rather than by position. Landing on the current item is a no-op.
  if (targetIndex === queueCursorRef.current) return null;
  const next = move ? moveToFront(items, event.toItemId) : items;
  const nextIndex = move ? 0 : targetIndex;
  return () => showItem(next, nextIndex, {
    paused: Boolean(event.paused),
    anchorServerMs: envelope.serverTime,
    updatedBy: envelope.senderId,
  });
}

function handleSearchItems(event, envelope, ctx) {
  const {
    currentItemRef, queueRef, autoFeedSuppressedItemRef,
    showItem, commitQueue, setQueueCursor,
    searchRequestIdRef, clearSearchPending, setRequestFeedback, setStatus,
  } = ctx;
  ctx.discoveryRequestsRef?.current?.delete(event.requestId);
  if (ctx.ignoredDiscoveryRef?.current?.has(event.requestId)) return null;
  const isOwnRequest = !event.requestId || event.requestId === searchRequestIdRef.current;
  if (isOwnRequest) { clearSearchPending(); setRequestFeedback(null); }
  const incoming = sanitizeItems(event.items);
  const query = String(event.query || '').slice(0, MAX_SEARCH_QUERY);
  if (String(event.requestId || '').startsWith('browse-')) {
    if (!isOwnRequest) return null;
    return () => {
      ctx.setSearchResults(incoming);
      setRequestFeedback(incoming.length ? null : { message: '没有找到可加入的视频', retry: true });
    };
  }
  if (!incoming.length) {
    if (!isOwnRequest) return null;
    const rawCount = Number(event.rawCount);
    return () => {
      setRequestFeedback({ message: `"${query}"这批没有新视频，可换关键词或重试`, retry: true });
      setStatus(rawCount === 0
        ? `没有搜到"${query}"的视频。换个关键词，或确认 x.com 已登录`
        : `"${query}"这批没有新视频，已过滤本房间出现过的内容；可换个关键词再试`);
    };
  }
  const currentId = currentItemRef.current?.id || '';
  const result = insertNext(queueRef.current, incoming, currentId, ctx.queueCursorRef.current, ctx.maxQueueItems);
  const placed = result.placed;
  autoFeedSuppressedItemRef.current = '';
  const finalQuery = query;
  return () => {
    if (!currentId && result.firstIndex >= 0) {
      showItem(result.items, result.firstIndex, {
        paused: false, anchorServerMs: envelope.serverTime, updatedBy: envelope.senderId,
      });
    } else {
      commitQueue(result.items);
      setQueueCursor(result.items.findIndex(item => item.id === currentId));
    }
    setStatus(placed > 0
      ? (currentId ? `已把 ${placed} 条"${finalQuery}"视频排到下一条，当前播放不变` : `已载入 ${placed} 条"${finalQuery}"视频`)
      : '搜索结果没有可加入的条目，队列可能已满');
  };
}

function handlePlayback(event, envelope, ctx) {
  const {
    currentItemRef, seekingRef, playbackRef, roomSyncRef, localAnchorRef,
    videoRef, serverNow, setPlayback, applyPlayback,
    replayingRef,
  } = ctx;
  if (!currentItemRef.current || event.itemId !== currentItemRef.current.id) return null;
  if (envelope.senderId === ctx.clientIdRef.current && !replayingRef.current) return null;

  // Stash mid-drag remote play/pause into the ref so our own seek on release
  // inherits the other viewer's action instead of undoing it room-wide.
  if (seekingRef?.current) {
    if (!playbackRef.current) return null;
    const anchorServerMs = Number(event.anchorServerMs) || envelope.serverTime;
    playbackRef.current = {
      ...playbackRef.current,
      itemId: event.itemId,
      generation: event.generation || roomSyncRef.current.generation,
      paused: Boolean(event.paused),
      anchorServerMs,
      rate: Math.min(2, Math.max(0.5, Number(event.rate) || 1)),
      updatedBy: event.updatedBy || envelope.senderId,
    };
    return () => setPlayback(playbackRef.current);
  }

  // Ignore remote playback anchored before our own recent action.
  const anchorServerMs = Number(event.anchorServerMs) || envelope.serverTime;
  const local = localAnchorRef.current;
  if (!event.version && !replayingRef.current && Date.now() - local.at < 3000 && anchorServerMs < local.anchorServerMs - 1000) return null;

  const next = {
    itemId: event.itemId,
    generation: event.generation || roomSyncRef.current.generation,
    positionMs: Math.max(0, Number(event.positionMs) || 0),
    paused: Boolean(event.paused),
    anchorServerMs,
    rate: Math.min(2, Math.max(0.5, Number(event.rate) || 1)),
    updatedBy: event.updatedBy || envelope.senderId,
  };

  const video = videoRef.current;
  const envelopeAge = serverNow() - (Number(envelope.serverTime) || serverNow());
  // A fresh pause should freeze every device on the same frame, so the first
  // correction after the transition may align far tighter than the steady
  // state allows. A late packet keeps the local frame instead.
  const wasPlaying = playbackRef.current?.paused === false;
  // A pause broadcast that arrived late describes where playback was, not where
  // it now is. Keep the pause but stay at the local frame instead of rewinding.
  if (!event.version && !event.seek && !replayingRef.current && next.paused && video && Number.isFinite(video.currentTime)
    && envelopeAge > 2000 && video.currentTime > 0
    && next.positionMs / 1000 < video.currentTime - 1.2) {
    next.positionMs = Math.round(video.currentTime * 1000);
    next.anchorServerMs = serverNow();
  }
  const pauseAlign = next.paused && wasPlaying && envelopeAge <= 2000;

  return () => {
    playbackRef.current = next;
    setPlayback(next);
    if (!replayingRef.current) applyPlayback(next, { force: event.seek === true, pauseAlign });
  };
}

function handleAgentError(event, ctx) {
  const { searchRequestIdRef, setRequestFeedback, setStatus, clearSearchPending } = ctx;
  const requestId = String(event.requestId || '');
  // A failed follow refresh belongs to the follows panel, not the search box.
  if (ctx.handleFollowErrorEvent?.(event)) return null;
  const isSearch = requestId && requestId === searchRequestIdRef.current;
  const message = String(event.message || 'unknown').slice(0, 300);
  return () => {
    if (!requestId || isSearch) {
      setRequestFeedback({ message: `电脑端解析失败：${message}`, retry: true });
      clearSearchPending();
    }
    setStatus(`电脑端解析失败：${message}`);
  };
}

// ─── Dispatcher ───────────────────────────────────────────────────────────────

/**
 * Dispatch a decrypted room message to its type-specific handler.
 * @param {object} envelope — raw network envelope (senderId, clientSeq, serverTime…)
 * @param {object} event — already-decrypted message content
 * @param {object} ctx — all App.jsx state / refs / callbacks the handlers need
 */
export function dispatchRoomEvent(envelope, event, ctx) {
  let sideEffect = null;

  switch (event.type) {

    case ctx.MSG.CHAT:
      sideEffect = handleChat(event, envelope, ctx);
      break;

    case ctx.MSG.ITEM:
      sideEffect = handleItem(event, envelope, ctx);
      break;

    case ctx.MSG.QUEUE_ADD:
      sideEffect = handleQueueAdd(event, envelope, ctx);
      break;

    case ctx.MSG.QUEUE_SET:
      sideEffect = handleQueueSet(event, envelope, ctx);
      break;

    case ctx.MSG.SEARCH_REQUEST:
      sideEffect = handleSearchRequest(event, ctx);
      break;

    case ctx.MSG.QUEUE_EDIT:
      sideEffect = handleQueueEdit(event, envelope, ctx);
      break;

    case ctx.MSG.QUEUE_NEXT:
      sideEffect = handleQueueNext(event, envelope, ctx);
      break;

    case ctx.MSG.QUEUE_PREV:
      sideEffect = handleQueuePrev(event, envelope, ctx);
      break;

    case ctx.MSG.QUEUE_JUMP:
      sideEffect = handleQueueJump(event, envelope, ctx);
      break;

    case ctx.MSG.SEARCH_ITEMS:
      sideEffect = handleSearchItems(event, envelope, ctx);
      break;

    case ctx.MSG.PLAYBACK:
      sideEffect = handlePlayback(event, envelope, ctx);
      break;

    case ctx.MSG.AGENT_ERROR:
      sideEffect = handleAgentError(event, ctx);
      break;

    // Recommendation handlers live in App.jsx — call directly.
    case ctx.MSG.RECOMMEND_REQUEST:
      ctx.handleRecommendRequestEvent(event);
      break;

    case ctx.MSG.RECOMMEND_ITEMS:
      ctx.handleRecommendItemsEvent(event);
      break;

    case ctx.MSG.RECOMMEND_ACTION:
      ctx.handleRecommendActionEvent(event, envelope);
      break;

    case ctx.MSG.RECOMMEND_SETTINGS:
      ctx.handleRecommendSettingsEvent(event);
      break;

    // The room computer broadcasts the account's saved tunables. Pure state.
    case ctx.MSG.AGENT_SETTINGS:
      ctx.handleAgentSettingsEvent?.(event);
      break;

    // The always-online computer answers a follow refresh. The follows hook
    // matches it to its pending request and opens the sealed payload.
    case ctx.MSG.FOLLOW_ITEMS:
      ctx.handleFollowItemsEvent?.(event);
      break;

    case ctx.MSG.LIKE_RESULT:
      ctx.handleLikeResultEvent?.(event);
      break;

    default:
      return;
  }

  if (!sideEffect) return;
  sideEffect();
  if ([ctx.MSG.QUEUE_NEXT, ctx.MSG.QUEUE_PREV, ctx.MSG.QUEUE_JUMP].includes(event.type)
    && !ctx.isSoloRoom && !ctx.replayingRef.current && envelope.senderId !== ctx.clientIdRef.current) {
    ctx.setStatus(`${ctx.senderName(envelope.senderId)} 切换了视频`);
  }
}
