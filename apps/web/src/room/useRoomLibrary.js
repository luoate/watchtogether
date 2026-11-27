import { useEffect, useRef, useState } from 'react';
import { cleanFollowFeed, mergeFollowFeed } from '@wt/shared';
import { SERVER_URL } from '../config.js';
import { cleanFavorites, mergeFavorites, persistFavorites } from '../favorites.js';
import { cleanTopics, mergeTopics, persistTopics } from '../topics.js';
import {
  cleanFollows,
  mergeFollows,
  persistFollowFeedCache,
  persistFollows,
} from '../follows.js';
import {
  fetchLibrary,
  loadLibraryMeta,
  openLibrary,
  pushLibrary,
  saveLibraryMeta,
  sealLibrary,
} from '../library-sync.js';
import { cleanSeenKeys, mergeSeenKeys, persistUserSeen } from '../seen.js';

// Synchronizes the signed-in account's encrypted library (favorites, topics,
// seen items, follows, follow feed cache) with the relay server.
export function useRoomLibrary({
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
}) {
  const [libraryMeta, setLibraryMeta] = useState(() => loadLibraryMeta(user.id));
  const [libraryState, setLibraryState] = useState('idle');
  const [libraryError, setLibraryError] = useState('');
  const [libraryBusy, setLibraryBusy] = useState(false);
  const librarySyncedRef = useRef({ favorites: '', topics: '', seen: '', follows: '', followfeed: '' });
  const libraryRunRef = useRef(0);
  const libraryBootRef = useRef('');

  function rememberLibrarySync(kind, at) {
    const stamp = Number(at) || Date.now();
    setLibraryMeta((prev) => {
      const field = `${kind}At`;
      const next = {
        ...prev,
        [field]: Math.max(Number(prev?.[field]) || 0, stamp),
      };
      saveLibraryMeta(user.id, next);
      return next;
    });
  }

  async function pushLibraryKind(kind, value) {
    const serialized = JSON.stringify(value);
    if (serialized === librarySyncedRef.current[kind]) return true;
    try {
      const payload = await sealLibrary(user.id, kind, value);
      const updatedAt = await pushLibrary(SERVER_URL, accountToken, kind, payload);
      librarySyncedRef.current[kind] = serialized;
      rememberLibrarySync(kind, updatedAt);
      return true;
    } catch (error) {
      setLibraryError(error?.message === 'library_too_large'
        ? '资料太大，无法完整同步到云端。可以先删掉一些收藏再试。'
        : error?.message === 'auth_required'
          ? '登录已过期，资料无法同步，请重新登录。'
          : '资料同步失败，请点“立即同步”重试。');
      return false;
    }
  }

  async function pullLibrary() {
    const run = libraryRunRef.current + 1;
    libraryRunRef.current = run;
    setLibraryBusy(true);
    setLibraryState('syncing');
    setLibraryError('');
    try {
      const remote = await fetchLibrary(SERVER_URL, accountToken);
      if (run !== libraryRunRef.current) return;
      const remoteValues = {};
      for (const kind of ['favorites', 'topics', 'seen', 'follows', 'followfeed']) {
        const record = remote?.[kind];
        if (!record?.payload) continue;
        try {
          const opened = await openLibrary(user.id, kind, record.payload);
          remoteValues[kind] = kind === 'favorites'
            ? cleanFavorites(opened)
            : kind === 'topics'
              ? cleanTopics(opened)
              : kind === 'follows' ? cleanFollows(opened)
                : kind === 'followfeed' ? cleanFollowFeed(opened) : [...cleanSeenKeys(opened)];
          if (Number(record.updatedAt)) rememberLibrarySync(kind, Number(record.updatedAt));
        } catch {
          // A record from an older, differently-keyed build cannot be read.
          // Keep the local copy and let the upload below replace it.
        }
      }
      if (run !== libraryRunRef.current) return;
      const localFavorites = favoritesRef.current;
      const localTopics = topicsRef.current;
      const localFollows = followsRef.current;
      const mergedFavorites = remoteValues.favorites
        && JSON.stringify(cleanFavorites(localFavorites)) === librarySyncedRef.current.favorites
        ? remoteValues.favorites
        : mergeFavorites(localFavorites, remoteValues.favorites || []);
      const mergedTopics = remoteValues.topics
        && JSON.stringify(cleanTopics(localTopics)) === librarySyncedRef.current.topics
        ? remoteValues.topics
        : mergeTopics(localTopics, remoteValues.topics || []);
      const mergedFollows = remoteValues.follows
        && JSON.stringify(cleanFollows(localFollows)) === librarySyncedRef.current.follows
        ? remoteValues.follows
        : mergeFollows(localFollows, remoteValues.follows || []);
      const mergedFeed = mergeFollowFeed(
        followFeedCacheRef.current,
        remoteValues.followfeed || {},
      );
      const localSeen = [...userSeenRef.current];
      const mergedSeen = remoteValues.seen
        && JSON.stringify(cleanSeenKeys(localSeen)) === librarySyncedRef.current.seen
        ? cleanSeenKeys(remoteValues.seen)
        : mergeSeenKeys(localSeen, remoteValues.seen || []);
      userSeenRef.current = mergedSeen;
      persistUserSeen(user.id, mergedSeen);
      favoritesRef.current = mergedFavorites;
      topicsRef.current = mergedTopics;
      followsRef.current = mergedFollows;
      persistFavorites(user.id, mergedFavorites);
      persistTopics(user.id, mergedTopics);
      persistFollows(user.id, mergedFollows);
      setFavorites(mergedFavorites);
      setTopics(mergedTopics);
      setFollows(mergedFollows);
      followFeedCacheRef.current = mergedFeed;
      persistFollowFeedCache(user.id, mergedFeed);
      setFollowFeedCache(mergedFeed);
      librarySyncedRef.current = {
        favorites: remoteValues.favorites ? JSON.stringify(remoteValues.favorites) : '',
        topics: remoteValues.topics ? JSON.stringify(remoteValues.topics) : '',
        seen: remoteValues.seen ? JSON.stringify(remoteValues.seen) : '',
        follows: remoteValues.follows ? JSON.stringify(remoteValues.follows) : '',
        followfeed: remoteValues.followfeed ? JSON.stringify(remoteValues.followfeed) : '',
      };
      setSeenRevision((revision) => revision + 1);
      setLibraryState('ready');
      void Promise.all([
        pushLibraryKind('favorites', mergedFavorites),
        pushLibraryKind('topics', mergedTopics),
        pushLibraryKind('seen', [...mergedSeen]),
        pushLibraryKind('follows', mergedFollows),
        pushLibraryKind('followfeed', mergedFeed),
      ]).then((results) => {
        if (results.every(Boolean)) setLibraryError('');
      });
    } catch (error) {
      if (run !== libraryRunRef.current) return;
      setLibraryState('error');
      setLibraryError(error?.message === 'auth_required'
        ? '登录已过期，请重新登录后再同步。'
        : '无法读取云端资料，请检查网络后重试。');
    } finally {
      if (run === libraryRunRef.current) setLibraryBusy(false);
    }
  }

  function syncLibraryNow() {
    void pullLibrary();
  }

  function librarySyncedLabel() {
    const stamps = ['favoritesAt', 'topicsAt']
      .map((field) => Number(libraryMeta?.[field]) || 0)
      .filter(Boolean);
    if (!stamps.length) return '';
    return new Date(Math.max(...stamps)).toLocaleString('zh-CN', {
      month: 'numeric',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  }

  function libraryStateLabel() {
    if (libraryState === 'ready') return '已加密同步';
    if (libraryState === 'error') return '需要处理';
    return '同步中';
  }

  useEffect(() => {
    if (libraryBootRef.current === user.id) return;
    libraryBootRef.current = user.id;
    void pullLibrary();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user.id]);

  const lastLibraryPushSnapshotRef = useRef({
    favorites: null,
    topics: null,
    seenRevision: -1,
    follows: null,
    followFeedCache: null,
  });

  // Debounce uploads so editing several favorites or swiping in stage mode
  // only serializes, encrypts, and uploads the kinds whose state actually changed.
  useEffect(() => {
    if (libraryState !== 'ready') return undefined;
    const timer = setTimeout(() => {
      const prev = lastLibraryPushSnapshotRef.current;
      const tasks = [];
      if (prev.favorites !== favorites) {
        tasks.push(pushLibraryKind('favorites', favoritesRef.current).then((ok) => {
          if (ok) prev.favorites = favorites;
          return ok;
        }));
      }
      if (prev.topics !== topics) {
        tasks.push(pushLibraryKind('topics', topicsRef.current).then((ok) => {
          if (ok) prev.topics = topics;
          return ok;
        }));
      }
      if (prev.seenRevision !== seenRevision) {
        tasks.push(pushLibraryKind('seen', [...userSeenRef.current]).then((ok) => {
          if (ok) prev.seenRevision = seenRevision;
          return ok;
        }));
      }
      if (prev.follows !== follows) {
        tasks.push(pushLibraryKind('follows', followsRef.current).then((ok) => {
          if (ok) prev.follows = follows;
          return ok;
        }));
      }
      if (prev.followFeedCache !== followFeedCache) {
        tasks.push(pushLibraryKind('followfeed', followFeedCacheRef.current).then((ok) => {
          if (ok) prev.followFeedCache = followFeedCache;
          return ok;
        }));
      }
      if (!tasks.length) return;
      void Promise.all(tasks).then((results) => {
        if (results.every(Boolean)) setLibraryError('');
      });
    }, 900);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [favorites, topics, follows, followFeedCache, libraryState, seenRevision]);

  return {
    libraryState,
    libraryError,
    libraryBusy,
    pullLibrary,
    syncLibraryNow,
    librarySyncedLabel,
    libraryStateLabel,
  };
}
