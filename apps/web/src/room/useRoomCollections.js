import { useMemo, useRef, useState } from 'react';
import {
  MAX_FEED_BATCH,
  MSG,
  cleanFollow,
  followKey,
  mergeFollowFeed,
  parseFollowInput,
  randomId,
} from '@wt/shared';
import {
  favoriteIdSet,
  loadFavorites,
  persistFavorites,
  removeFavorite as withoutFavorite,
  toggleFavorite as toggleFavoriteIn,
} from '../favorites.js';
import {
  clearSeenHistory as wipeSeenHistory,
  loadSeenHistory,
  persistSeenHistory,
  recordSeenHistory,
} from '../seen-history.js';
import {
  TOPIC_LIMIT,
  addTopic as appendTopic,
  loadTopics,
  normalizeTopic,
  persistTopics,
  removeTopic as dropTopic,
} from '../topics.js';
import {
  cleanFollows,
  loadFollowFeedCache,
  loadFollows,
  persistFollowFeedCache,
  persistFollows,
  removeFollow as withoutFollow,
} from '../follows.js';
import { useRoomLibrary } from './useRoomLibrary.js';

// Shared patch helper: swap variants/poster for the matching entry, keep position.
function variantsPatch(list, userId, persist, setList, item) {
  const index = list.findIndex((entry) => entry.id === item.id);
  if (index < 0) return;
  const next = [...list];
  next[index] = {
    ...next[index],
    variants: item.variants,
    poster: item.poster || next[index].poster,
  };
  persist(userId, next);
  setList(next);
}

// Owns the signed-in account's personal collections (favorites, topics,
// watched history, followed authors, follow feed cache), X like write-back,
// and encrypted account library sync.
export function useRoomCollections({
  user,
  accountToken,
  userSeenRef,
  seenRevision,
  setSeenRevision,
  joined,
  roomClosed,
  agentConnectedRef,
  currentItemRef,
  queueRef,
  sendEvent,
  setStatus,
  getSettings,
}) {
  const [favorites, setFavorites] = useState(() => loadFavorites(user.id));
  // Watched history is local-only: a trail of what this account watched on
  // this device, never uploaded with the encrypted account library.
  const [seenHistory, setSeenHistory] = useState(() => loadSeenHistory(user.id));
  const seenHistoryRef = useRef(seenHistory);
  seenHistoryRef.current = seenHistory;
  const [topics, setTopics] = useState(() => loadTopics(user.id));
  const [follows, setFollows] = useState(() => loadFollows(user.id));
  // Last follow refresh fetched by any device that runs the extension. Phones
  // read it instead of asking X directly, which they cannot do.
  const [followFeedCache, setFollowFeedCache] = useState(() => loadFollowFeedCache(user.id));
  const favoritesRef = useRef(favorites);
  favoritesRef.current = favorites;
  const topicsRef = useRef(topics);
  topicsRef.current = topics;
  const followsRef = useRef(follows);
  followsRef.current = follows;
  // Where the next follow video is inserted: after the last one inserted, so
  // several clicks in a row keep their order.
  const followAnchorRef = useRef('');
  const followFeedCacheRef = useRef(followFeedCache);
  followFeedCacheRef.current = followFeedCache;
  const [topicsEditing, setTopicsEditing] = useState(false);
  const [topicDraft, setTopicDraft] = useState('');
  const likeRequestsRef = useRef(new Map());

  const favoriteIds = useMemo(() => favoriteIdSet(favorites), [favorites]);
  const followHandles = useMemo(
    () => new Set(follows.map((entry) => followKey(entry)).filter(Boolean)),
    [follows],
  );

  const {
    libraryState,
    libraryError,
    libraryBusy,
    pullLibrary,
    syncLibraryNow,
    librarySyncedLabel,
    libraryStateLabel,
  } = useRoomLibrary({
    user,
    accountToken,
    favorites,
    setFavorites,
    favoritesRef,
    topics,
    setTopics,
    topicsRef,
    follows,
    setFollows,
    followsRef,
    followFeedCache,
    setFollowFeedCache,
    followFeedCacheRef,
    userSeenRef,
    seenRevision,
    setSeenRevision,
  });

  // Watched history record: newest first, capped at 100 entries.
  function recordSeenItem(item) {
    if (!item?.id) return;
    const result = recordSeenHistory(seenHistoryRef.current, item);
    if (!result.changed) return;
    persistSeenHistory(user.id, result.history);
    setSeenHistory(result.history);
  }

  function clearSeenHistory() {
    wipeSeenHistory(user.id);
    setSeenHistory([]);
    setStatus('已清空看过记录');
  }

  function addTopicPreset() {
    const result = appendTopic(topics, topicDraft);
    if (!result.added) {
      setStatus(
        result.reason === 'duplicate'
          ? '这个关键词已经在按钮里了'
          : result.reason === 'full'
            ? `最多 ${TOPIC_LIMIT} 个关键词按钮`
            : '先输入一个关键词',
      );
      return;
    }
    setTopics(result.topics);
    setTopicDraft('');
    setStatus(persistTopics(user.id, result.topics)
      ? `已添加关键词“${normalizeTopic(topicDraft)}”`
      : '关键词已添加，但浏览器不允许保存，刷新后会丢失');
  }

  function removeTopicPreset(topic) {
    const next = dropTopic(topics, topic);
    if (next.length === topics.length) return;
    setTopics(next);
    setStatus(persistTopics(user.id, next)
      ? `已删除关键词“${topic}”`
      : '关键词已删除，但浏览器不允许保存，刷新后可能恢复');
  }

  function syncLikeToX(tweetId, liked) {
    const id = String(tweetId || '');
    if (!/^\d{5,25}$/.test(id)) return;
    if (!joined || roomClosed || !agentConnectedRef.current) return;
    const requestId = randomId('l-');
    likeRequestsRef.current.set(requestId, { tweetId: id, liked: Boolean(liked) });
    if (likeRequestsRef.current.size > 100) {
      const oldest = likeRequestsRef.current.keys().next().value;
      likeRequestsRef.current.delete(oldest);
    }
    sendEvent({
      type: MSG.LIKE_SET,
      requestId,
      tweetId: id,
      liked: Boolean(liked),
    }).catch(() => {});
  }

  function handleLikeResultEvent(event) {
    const requestId = String(event?.requestId || '');
    if (!requestId || !likeRequestsRef.current.has(requestId)) return;
    const pending = likeRequestsRef.current.get(requestId);
    likeRequestsRef.current.delete(requestId);
    if (event.ok) {
      setStatus(pending.liked ? '已收藏并同步到 X 喜欢' : '已取消收藏并同步取消 X 喜欢');
      return;
    }
    const reason = String(event.error || '未知错误').slice(0, 120);
    setStatus(pending.liked
      ? `已本地收藏，但同步 X 喜欢失败：${reason}`
      : `已本地取消收藏，但取消 X 喜欢失败：${reason}`);
  }

  function toggleFavoriteItem(item) {
    if (!item) {
      setStatus('先播放一条视频，再收藏');
      return;
    }
    const result = toggleFavoriteIn(favorites, item);
    if (!result.changed) {
      setStatus('这个视频暂时无法收藏');
      return;
    }
    const saved = persistFavorites(user.id, result.favorites);
    setFavorites(result.favorites);
    syncLikeToX(item.id, result.added);
    if (!saved) {
      setStatus('收藏已更新，但浏览器本地存储不可写，刷新后会丢失');
      return;
    }
    setStatus(result.added
      ? '已收藏，右侧“收藏”里可以当队列播放'
      : '已取消收藏');
  }

  function favoriteCurrentItem() {
    toggleFavoriteItem(currentItemRef.current);
  }

  function dropFavorite(id) {
    const next = withoutFavorite(favorites, id);
    if (next.length === favorites.length) return;
    const saved = persistFavorites(user.id, next);
    setFavorites(next);
    syncLikeToX(id, false);
    setStatus(saved
      ? '已从收藏移除'
      : '已从收藏移除，但浏览器本地存储不可写，刷新后可能恢复');
  }

  // A re-resolved item arrived with fresh CDN URLs: patch the same id in the
  // queue (handleItem did that), favorites and watched history, so a favorite
  // kept too long also gets its links renewed for free.
  function onReresolvedItem(item) {
    if (!item?.id) return;
    if (favoritesRef.current.some((entry) => entry.id === item.id)) {
      variantsPatch(favoritesRef.current, user.id, persistFavorites, setFavorites, item);
    }
    if (seenHistoryRef.current.some((entry) => entry.id === item.id)) {
      variantsPatch(seenHistoryRef.current, user.id, persistSeenHistory, setSeenHistory, item);
    }
  }

  // Followed X authors. The list is private to the account: it mirrors to this
  // browser and rides the encrypted library, never a room event. Only queueing
  // a video is broadcast.
  function commitFollows(next) {
    const clean = cleanFollows(next);
    followsRef.current = clean;
    setFollows(clean);
    return persistFollows(user.id, clean);
  }

  // The refresh result is derived data. A refresh covers only one batch of
  // authors, so the update is merged per handle (newer check wins) instead of
  // replacing the cache; groups for authors no longer followed are dropped to
  // keep the encrypted record small.
  function commitFollowFeedCache(update) {
    const allowed = new Set(followsRef.current.map((entry) => followKey(entry)).filter(Boolean));
    const merged = mergeFollowFeed(followFeedCacheRef.current, update);
    const cache = {
      ...merged,
      groups: merged.groups.filter((group) => allowed.has(followKey(group))),
    };
    followFeedCacheRef.current = cache;
    setFollowFeedCache(cache);
    persistFollowFeedCache(user.id, cache);
  }

  function resolveFollowTarget(raw, defaultPlatform = 'x') {
    if (typeof raw === 'string') {
      return parseFollowInput(raw, { defaultPlatform });
    }
    if (raw && typeof raw === 'object') {
      if (raw.platform && !['x', 'youtube'].includes(raw.platform)) return null;
      if (raw.platform === 'youtube' || raw.channelId) {
        return parseFollowInput(raw.channelId || raw.handle, { defaultPlatform: 'youtube' })
          || (raw.handle ? { platform: 'youtube', handle: raw.handle, channelId: raw.channelId || '' } : null);
      }
      return parseFollowInput(raw.handle, { defaultPlatform: raw.platform || defaultPlatform });
    }
    return null;
  }

  function followLabel(target) {
    if (!target) return '';
    if (target.platform === 'youtube') {
      return target.handle ? `@${target.handle}` : target.channelId;
    }
    return `@${target.handle}`;
  }

  function followAuthor(raw, options = {}) {
    const target = resolveFollowTarget(raw, options.defaultPlatform || 'x');
    if (!target) {
      setStatus('无法识别这个账号，请填 @handle、x.com 或 youtube.com/@频道 / UC 频道 ID');
      return false;
    }
    const key = followKey(target);
    if (followsRef.current.some(entry => followKey(entry) === key)) {
      setStatus(`已经关注 ${followLabel(target)}`);
      return false;
    }
    const followsLimit = getSettings().followsLimit;
    if (followsRef.current.length >= followsLimit) {
      setStatus(`最多关注 ${followsLimit} 位作者，先取消一些`);
      return false;
    }
    const seed = typeof raw === 'object' && raw ? raw : {};
    const entry = cleanFollow({
      ...target,
      name: seed.name,
      avatar: seed.avatar,
      addedAt: Date.now(),
    });
    if (!entry) {
      setStatus('无法识别这个账号，请检查格式');
      return false;
    }
    commitFollows([entry, ...followsRef.current]);
    setStatus(`已关注 ${followLabel(entry)}，在右侧“关注”里可以查看更新`);
    return true;
  }

  function unfollowAuthor(raw) {
    const target = resolveFollowTarget(raw) || (typeof raw === 'object' && raw ? raw : null);
    const key = followKey(target);
    if (!key) return;
    const next = withoutFollow(followsRef.current, key);
    if (next.length === followsRef.current.length) return;
    commitFollows(next);
    setStatus(`已取消关注 ${followLabel(target)}`);
  }

  function toggleFollowAuthor(raw) {
    const target = resolveFollowTarget(raw);
    if (!target) {
      setStatus('这条视频没有可关注的作者');
      return;
    }
    const key = followKey(target);
    if (followsRef.current.some(entry => followKey(entry) === key)) {
      unfollowAuthor(target);
      return;
    }
    followAuthor(raw);
  }

  // QUEUE_ADD validates at most MAX_FEED_BATCH items per encrypted message, so a
  // whole author page goes out in several additions rather than being cut. Each
  // addition lands after the current video, or after the previous addition.
  async function enqueueFollowItems(items) {
    const known = new Set(queueRef.current.map(item => item.id));
    const accepted = [];
    const maxQueueItems = getSettings().maxQueueItems;
    for (const item of Array.isArray(items) ? items : []) {
      if (!item?.id || known.has(item.id)) continue;
      if (queueRef.current.length + accepted.length >= maxQueueItems) break;
      known.add(item.id);
      accepted.push(item);
    }
    if (!accepted.length) {
      setStatus('这些视频已经在队列里了');
      return false;
    }
    const inQueue = (id) => Boolean(id) && queueRef.current.some(item => item.id === id);
    const currentId = currentItemRef.current?.id || '';
    let afterItemId = inQueue(followAnchorRef.current) ? followAnchorRef.current
      : inQueue(currentId) ? currentId : '';
    let sent = 0;
    for (let index = 0; index < accepted.length; index += MAX_FEED_BATCH) {
      const chunk = accepted.slice(index, index + MAX_FEED_BATCH);
      const result = await sendEvent({ type: MSG.QUEUE_ADD, items: chunk, afterItemId });
      if (!result?.ok) {
        setStatus('加入队列失败，请稍后重试');
        return false;
      }
      sent += chunk.length;
      afterItemId = chunk[chunk.length - 1].id;
    }
    followAnchorRef.current = afterItemId;
    setStatus(`已把 ${sent} 条视频排到当前视频之后`);
    return true;
  }

  return {
    favorites,
    favoritesRef,
    favoriteIds,
    seenHistory,
    seenHistoryRef,
    topics,
    topicsRef,
    topicsEditing,
    setTopicsEditing,
    topicDraft,
    setTopicDraft,
    follows,
    followsRef,
    followHandles,
    followFeedCache,
    followFeedCacheRef,
    followAnchorRef,
    libraryState,
    libraryError,
    libraryBusy,
    pullLibrary,
    syncLibraryNow,
    librarySyncedLabel,
    libraryStateLabel,
    recordSeenItem,
    clearSeenHistory,
    addTopicPreset,
    removeTopicPreset,
    handleLikeResultEvent,
    toggleFavoriteItem,
    favoriteCurrentItem,
    dropFavorite,
    onReresolvedItem,
    commitFollows,
    commitFollowFeedCache,
    followAuthor,
    unfollowAuthor,
    toggleFollowAuthor,
    enqueueFollowItems,
  };
}
