// Follow refresh state for one room page. The list itself lives in App (so the
// account library can sync it); this hook owns one author's page of videos, the
// paging cursor that moves to older batches, and the enqueue action.
//
// Which fetch path runs depends on the device:
//   - a browser with the extension calls it directly (nothing leaves the machine);
//   - any other device (a phone) seals the request to the always-online
//     computer's key and gets the answer back through the room;
//   - without either, the panel shows the newest page stored in the account
//     library (the server's encrypted copy).
//
// Only the first, newest page is written to the account library. Older batches
// exist in this room session only, on the device that asked for them.

import { useEffect, useRef, useState } from 'react';
import {
  FOLLOW_EXCLUDE_MAX,
  FOLLOW_PAGE_SIZE,
  MSG,
  b64urlEncode,
  feedStateFromCache,
  followKey,
  followPageRequest,
  followPagingFromReply,
  normalizeHandle,
  randomBytes,
  randomId,
} from '@wt/shared';
import {
  getComputerKey,
  openFollowReply,
  sealFollowRequestForComputer,
} from '../computer-key.js';
import {
  extensionBridgeAvailable,
  loadExtensionId,
  requestFollowFeed,
  saveExtensionId,
} from '../follow-feed.js';
import { sanitizeItem } from './sanitize.js';

// Opening the panel repeatedly should not re-pull the library each time.
const OPEN_PULL_MIN_MS = 60_000;
// The computer may have to open or reuse an x.com tab before it answers.
const ROOM_REFRESH_TIMEOUT_MS = 50_000;

export function useFollows({
  user, follows, followsRef, active, joined, cache, agentConnected, serverUrl, sendEvent,
  commitFollows, onCacheChange, enqueueItems, setStatus, pullLibrary,
  pageSize = FOLLOW_PAGE_SIZE,
}) {
  const depsRef = useRef({
    user, commitFollows, onCacheChange, enqueueItems, setStatus, pullLibrary,
    agentConnected, sendEvent, serverUrl,
  });
  depsRef.current = {
    user, commitFollows, onCacheChange, enqueueItems, setStatus, pullLibrary,
    agentConnected, sendEvent, serverUrl,
  };

  // The account's saved follows page size, bounded like the daemon side.
  const pageLimit = Math.min(25, Math.max(1, Math.floor(Number(pageSize) || FOLLOW_PAGE_SIZE)));
  const pageLimitRef = useRef(pageLimit);
  pageLimitRef.current = pageLimit;

  // { [handleKey]: { handle, items, checkedAt, batch } }
  const [feed, setFeed] = useState({});
  const feedRef = useRef(feed);
  feedRef.current = feed;

  // Per-author paging state, kept for this room session only:
  // { [handleKey]: { cursor, shown: [ids], exhausted, batch } }
  const pagerRef = useRef({});
  const joinedRef = useRef(false);

  const [busyKey, setBusyKey] = useState('');
  const busyRef = useRef('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [extensionId, setExtensionId] = useState(() => loadExtensionId());
  const extensionIdRef = useRef(extensionId);
  extensionIdRef.current = extensionId;
  const lastPullRef = useRef(0);
  // The in-flight room request:
  // { requestId, replyKey, key, request, resolve, reject, timer }
  const pendingRef = useRef(null);

  // Each room entry starts a fresh paging session, so the first refresh of an
  // author asks for the newest ten again instead of where the last room left
  // off. Cards stay on screen; only their batch label resets.
  useEffect(() => {
    if (!joined) {
      joinedRef.current = false;
      return;
    }
    if (joinedRef.current) return;
    joinedRef.current = true;
    pagerRef.current = {};
    setFeed((current) => {
      if (!Object.keys(current).length) return current;
      const next = {};
      for (const [key, value] of Object.entries(current)) next[key] = { ...value, batch: 1 };
      return next;
    });
    setNotice('');
  }, [joined]);

  function connectExtension(raw) {
    const result = saveExtensionId(raw);
    if (!result.ok) {
      setError(result.error);
      return result;
    }
    setExtensionId(result.id);
    setError('');
    return result;
  }

  function clearPending() {
    const pending = pendingRef.current;
    if (!pending) return null;
    clearTimeout(pending.timer);
    pendingRef.current = null;
    return pending;
  }

  function failPending(message) {
    const pending = clearPending();
    if (pending) pending.reject(new Error(message));
  }

  useEffect(() => () => {
    const pending = pendingRef.current;
    if (!pending) return;
    clearTimeout(pending.timer);
    pendingRef.current = null;
    pending.reject(new Error('刷新已取消'));
  }, []);

  function beginBusy(key) {
    busyRef.current = key;
    setBusyKey(key);
    setError('');
    setNotice('');
  }

  function endBusy() {
    busyRef.current = '';
    setBusyKey('');
    clearPending();
  }

  // A reply page becomes the author's cards, and its cursor becomes where the
  // next refresh continues. The first page (no cursor) is the newest ten and is
  // the only one published to the shared encrypted library.
  function applyPage(key, group, fetchedAt, request) {
    const isYouTube = group?.platform === 'youtube' || Boolean(request.channels?.length);
    const channelId = isYouTube ? (group?.channelId || request.channels?.[0]?.channelId || '') : '';
    const handle = isYouTube
      ? (group?.handle || request.channels?.[0]?.handle || '')
      : (normalizeHandle(group?.handle) || request.handles[0]);
    const label = isYouTube ? (handle ? `@${handle}` : channelId) : handle;
    const rawItems = Array.isArray(group?.items) ? group.items : [];
    const items = rawItems
      .map(sanitizeItem)
      .filter(Boolean)
      .slice(0, pageLimitRef.current);

    const pager = pagerRef.current[key] || { shown: [], batch: 0 };
    const previous = feedRef.current[key];
    const shown = [...new Set([
      ...(Array.isArray(pager.shown) ? pager.shown : []),
      ...items.map((item) => item.id),
    ])].slice(-FOLLOW_EXCLUDE_MAX);
    const batch = request.restart ? 1 : (pager.batch || 1) + 1;
    pagerRef.current[key] = {
      cursor: group?.cursor || '',
      exhausted: group?.exhausted === true || items.length === 0,
      shown,
      batch,
    };

    const feedEntry = isYouTube
      ? { platform: 'youtube', handle, channelId, items, checkedAt: fetchedAt, batch }
      : { handle, items, checkedAt: fetchedAt, batch };

    if (items.length) {
      setFeed((current) => ({ ...current, [key]: feedEntry }));
    } else if (!previous || !request.restart) {
      // An older page with nothing left: keep the cards on screen.
      setNotice(`${label} 没有更早的视频了；再点一次刷新会回到最新一批`);
    } else {
      setFeed((current) => ({ ...current, [key]: { ...feedEntry, items: [], batch: 1 } }));
    }

    depsRef.current.commitFollows(followsRef.current.map((entry) => {
      if (followKey(entry) !== key) return entry;
      const profile = rawItems.find((item) => item?.name || item?.avatar) || {};
      const avatar = String(profile.avatar || '');
      const validAvatar = avatar.startsWith('https://pbs.twimg.com/')
        || avatar.startsWith('https://yt3.ggpht.com/')
        || avatar.startsWith('https://yt3.googleusercontent.com/');
      return {
        ...entry,
        ...(isYouTube && channelId && !entry.channelId ? { channelId } : {}),
        ...(isYouTube && handle && !entry.handle ? { handle } : {}),
        name: entry.name || String(profile.name || '').slice(0, 60),
        avatar: entry.avatar || (validAvatar ? avatar : ''),
        lastCheckedAt: fetchedAt,
      };
    }));

    if (request.restart && items.length) {
      depsRef.current.onCacheChange?.({
        v: 1,
        updatedAt: fetchedAt,
        groups: [isYouTube
          ? { platform: 'youtube', handle, channelId, checkedAt: fetchedAt, items }
          : { handle, checkedAt: fetchedAt, items }],
      });
    }
  }

  async function runLocal(key, request) {
    const id = extensionIdRef.current || loadExtensionId();
    const reply = await requestFollowFeed(id, request);
    const group = (reply.groups || []).find((entry) => followKey(entry) === key)
      || (reply.groups || [])[0];
    if (!group) throw new Error('扩展没有返回这个作者的视频');
    applyPage(key, group, reply.fetchedAt, request);
  }

  async function runRoom(key, request) {
    const { serverUrl: url } = depsRef.current;
    const info = await getComputerKey(url).catch(() => null);
    if (!info?.publicKey) {
      throw new Error('电脑端还没有登记公钥，先在那台电脑上完成扩展配对');
    }
    const requestId = randomId('f-');
    const replyKey = randomBytes(32);
    let sealed;
    try {
      sealed = await sealFollowRequestForComputer(info.publicKey, {
        v: 1,
        requestId,
        handles: request.handles,
        ...(request.channels?.length ? { channels: request.channels } : {}),
        replyKey: b64urlEncode(replyKey),
        cursor: request.cursor,
        exclude: request.exclude,
        limit: request.limit,
      }, requestId);
    } catch {
      throw new Error('无法加密刷新请求，请刷新页面后重试');
    }

    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingRef.current = null;
        reject(new Error('电脑端没有响应，确认那台电脑在线后再试'));
      }, ROOM_REFRESH_TIMEOUT_MS);
      pendingRef.current = { requestId, replyKey, key, request, resolve, reject, timer };
      Promise.resolve(depsRef.current.sendEvent({
        type: MSG.FOLLOW_REQUEST, requestId, sealed,
      }))
        .then((sent) => {
          if (!sent?.ok) failPending('关注刷新请求没有发出去，请稍后重试');
        })
        .catch((failure) => failPending(String(failure?.message || failure || '关注刷新请求没有发出去')));
    });
  }

  // Refresh one author or channel. The first call of a session asks for the
  // newest ten; each later call continues from the previous cursor and excludes
  // the ids already shown, so it returns ten older videos. Once the cursor runs
  // out the next call starts over at the newest ten.
  async function refreshAuthor(raw) {
    const isYouTube = typeof raw === 'object' && raw?.platform === 'youtube';
    let key = '';
    let request = null;
    if (isYouTube) {
      key = followKey(raw);
      if (!key || busyRef.current) return;
      const next = followPageRequest(pagerRef.current[key]);
      request = {
        handles: [],
        channels: [{ platform: 'youtube', handle: raw.handle || '', channelId: raw.channelId || '' }],
        cursor: next.cursor,
        exclude: next.exclude,
        limit: pageLimitRef.current,
        restart: next.restart,
      };
    } else {
      const handle = normalizeHandle(typeof raw === 'string' ? raw : raw?.handle);
      if (!handle || busyRef.current) return;
      key = handle.toLowerCase();
      const next = followPageRequest(pagerRef.current[key]);
      request = {
        handles: [handle],
        cursor: next.cursor,
        exclude: next.exclude,
        limit: pageLimitRef.current,
        restart: next.restart,
      };
    }

    beginBusy(key);
    try {
      const id = extensionIdRef.current || loadExtensionId();
      if (!isYouTube && extensionBridgeAvailable() && id) {
        await runLocal(key, request);
      } else if (depsRef.current.agentConnected) {
        await runRoom(key, request);
      } else {
        throw new Error('电脑端不在线：在电脑端刷新一次后，结果会同步到这里');
      }
    } catch (failure) {
      setError(String(failure?.message || failure));
    } finally {
      endBusy();
    }
  }

  // The room dispatcher hands decrypted events here.
  async function handleRoomEvent(event) {
    if (event?.type !== MSG.FOLLOW_ITEMS) return;
    const pending = pendingRef.current;
    if (!pending || event.requestId !== pending.requestId) return;
    clearPending();
    try {
      const reply = await openFollowReply(pending.replyKey, pending.requestId, event.sealed);
      const page = followPagingFromReply(reply, pending.requestId);
      if (!page) throw new Error('电脑端返回的数据无效');
      const group = page.groups.find((entry) => followKey(entry) === pending.key)
        || page.groups[0];
      if (!group) throw new Error('电脑端没有返回这个作者的视频');
      applyPage(pending.key, group, page.fetchedAt, pending.request);
      pending.resolve(true);
    } catch (failure) {
      pending.reject(failure instanceof Error ? failure : new Error(String(failure)));
    }
  }

  function handleRoomError(event) {
    const pending = pendingRef.current;
    if (!pending || String(event?.requestId || '') !== pending.requestId) return false;
    const message = String(event?.message || '电脑端解析失败').slice(0, 200);
    clearPending();
    pending.reject(new Error(message));
    return true;
  }

  // Show the newest page a device with the extension published into the
  // account library. This never fetches X by itself: the first explicit refresh
  // is what asks for the latest ten.
  useEffect(() => {
    const cached = feedStateFromCache(cache, follows);
    setFeed((current) => {
      const merged = { ...cached };
      for (const [key, value] of Object.entries(current)) {
        if ((value.checkedAt || 0) > (cached[key]?.checkedAt || 0)) merged[key] = value;
      }
      return merged;
    });
  }, [cache, follows]);

  useEffect(() => {
    if (!active) return;
    if (!followsRef.current.length) return;
    if (Date.now() - lastPullRef.current < OPEN_PULL_MIN_MS) return;
    lastPullRef.current = Date.now();
    void depsRef.current.pullLibrary?.();
  }, [active, followsRef]);

  async function queueItems(items) {
    if (!Array.isArray(items) || !items.length) return false;
    return depsRef.current.enqueueItems(items);
  }

  return {
    feed,
    busy: Boolean(busyKey),
    busyKey,
    error,
    notice,
    extensionId,
    bridgeAvailable: extensionBridgeAvailable(),
    agentOnline: Boolean(agentConnected),
    connectExtension,
    refreshAuthor,
    handleRoomEvent,
    handleRoomError,
    queueItems,
    clearError: () => setError(''),
  };
}
