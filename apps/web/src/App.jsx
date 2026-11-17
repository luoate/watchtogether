import React, { useCallback, useEffect, useRef, useState } from 'react';
import { roomConnection } from './transport.js';
import {
  BloomFilter,
  EXPLORE_TOPICS,
  MAX_FEED_BATCH,
  MAX_QUEUE_ITEMS,
  MSG,
  RECOMMEND_AUTO_LIMIT,
  RECOMMEND_BATCH_TTL_MS,
  RECOMMEND_EXPLORE_NEXT_LIMIT,
  RECOMMEND_INITIAL_LIMIT,
  RECOMMEND_MANUAL_LIMIT,
  RECOMMEND_REQUEST_TTL_MS,
  ROOM_CAPACITY,
  buildSeenBloom,
  generateRoomKey,
  planInitialSources,
  planRecommendationSources,
  publicRoomKey,
  randomId,
  recommendationRandom,
  recommendationSeed,
  recommendationShuffle,
  seenExclusionIds,
} from '@wt/shared';
import { createCipher } from './crypto.js';
import {
  deliverRoomKey,
  getComputerKey,
  pairComputerExtension,
  requestComputerRooms,
  wrapRoomKeyForComputer,
} from './computer-key.js';
import { clearAccount, currentAccount, login, loginAdmin, saveAccount, verifyAccount } from './account.js';
import { Icon } from './icons.jsx';
import { RoomDialog } from './RoomDialog.jsx';
import { RecommendationPanel } from './RecommendationPanel.jsx';
import { sendRoomEvent, queueAdmission, confirmationStillValid } from './interaction.js';
import {
  cleanFavorites,
  favoriteIdSet,
  favoriteQueueBatch,
  loadFavorites,
  mergeFavorites,
  persistFavorites,
  removeFavorite as withoutFavorite,
  toggleFavorite as toggleFavoriteIn,
} from './favorites.js';
import {
  TOPIC_LIMIT,
  TOPIC_MAX_LENGTH,
  addTopic as appendTopic,
  cleanTopics,
  loadTopics,
  mergeTopics,
  normalizeTopic,
  persistTopics,
  removeTopic as dropTopic,
} from './topics.js';
import {
  fetchLibrary,
  loadLibraryMeta,
  openLibrary,
  pushLibrary,
  saveLibraryMeta,
  sealLibrary,
} from './library-sync.js';
import { autoFeedKey, editQueue, insertNext, insertQueue, moveToFront, selectQueueItem } from './queue.js';
import { cleanSeenKeys, loadUserSeen, mergeSeenKeys, persistUserSeen, rememberItems } from './seen.js';
import {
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
} from './recommendation-state.js';
import { roomPositionMs } from './playback-clock.js';
import { clockIsFresh, playbackCorrection, NOOP_DRIFT_MS, START_GRACE_MS } from './playback-sync.js';
import { SYNC_PROTOCOL, RECOVERY_MS, READY_MS, createIntentClock, createRoomState, acceptIntent, eventFields, generationOf, recoveryWins, freshStatus, eligiblePeers, readinessDecision, bufferedAhead, mediaReady, serialIngress } from './room-sync.js';
import {
  peerPlaybackLabel,
  localPlaybackLabel,
  localPlaybackState,
  roomStateInfo,
  syncStateInfo,
} from './sync-state.js';
import { useTheme } from './theme.js';
import './styles.css';

const SERVER_URL =
  import.meta.env.VITE_SERVER_URL ||
  (location.port === '5173'
    ? `${location.protocol}//${location.hostname}:8080`
    : location.origin);

function deriveAgentUrl(serverUrl) {
  if (import.meta.env.VITE_TRANSPORT === 'polling') return new URL('/api', serverUrl).toString();
  try {
    const url = new URL(serverUrl);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    url.port = '8081';
    url.pathname = '/agent';
    url.search = '';
    url.hash = '';
    return url.toString();
  } catch {
    return 'ws://localhost:8081/agent';
  }
}

const AGENT_URL = import.meta.env.VITE_AGENT_URL || deriveAgentUrl(SERVER_URL);

function getOrCreate(storageKey, factory) {
  let value = sessionStorage.getItem(storageKey);
  if (!value) {
    value = factory();
    sessionStorage.setItem(storageKey, value);
  }
  return value;
}

function roomIdFromPath() {
  const match = location.pathname.match(/^\/r\/([A-Z0-9]{6})\/?$/);
  return match ? match[1] : null;
}

function keyFromHash() {
  const raw = location.hash.startsWith('#') ? location.hash.slice(1) : '';
  return new URLSearchParams(raw).get('k') || '';
}

function formatTime(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
  const total = Math.floor(seconds);
  const minutes = Math.floor(total / 60);
  const rest = total % 60;
  return `${minutes}:${String(rest).padStart(2, '0')}`;
}

function formatRelativeTime(ms) {
  const value = Number(ms);
  if (!Number.isFinite(value) || value <= 0) return '刚刚';
  const diff = Math.max(0, Date.now() - value);
  if (diff < 60_000) return '刚刚';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  return `${Math.floor(diff / 86_400_000)} 天前`;
}

function formatClock(ms) {
  try {
    return new Date(ms || Date.now()).toLocaleTimeString('zh-CN', {
      hour12: false,
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return '';
  }
}

const ROOM_MODE_LABEL = { solo: '单人', shared: '一起看', public: '公开' };

function isHttpsHost(url, hostname) {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' && parsed.hostname === hostname;
  } catch {
    return false;
  }
}

function sanitizeAspect(raw) {
  if (!Array.isArray(raw) || raw.length !== 2) return 0;
  const width = Number(raw[0]);
  const height = Number(raw[1]);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return 0;
  return Math.min(3, Math.max(0.33, width / height));
}

// Hands the room key to the always-online computer resolver. The key is
// wrapped to the extension's published P-256 key in this browser; the server
// stores only the wrapper. Delivery is best effort: the room page retries when
// the owner is around and the computer is reachable.
async function deliverRoomKeyToComputer(roomId, roomKey, ownerToken, accountToken = '') {
  if (!roomKey) return { ok: false, error: '房间密钥还没有准备好' };
  const info = await getComputerKey(SERVER_URL);
  if (!info?.publicKey) return { ok: false, error: '电脑端还没有登记公钥' };

  const send = async (keyId, publicKey) => {
    const wrapped = await wrapRoomKeyForComputer(publicKey, roomKey, roomId);
    await deliverRoomKey(SERVER_URL, roomId, ownerToken, wrapped, { accountToken });
    return { ok: true, keyId };
  };

  try {
    return await send(info.keyId, info.publicKey);
  } catch (error) {
    // The extension registered a new keypair while this page held the old one.
    // Re-read the key and wrap again, but only if it really changed.
    if (error?.status === 409 && error.data?.error === 'computer_key_changed') {
      const fresh = await getComputerKey(SERVER_URL);
      if (fresh?.publicKey) {
        const retried = await send(fresh.keyId, fresh.publicKey);
        return retried;
      }
    }
    return {
      ok: false,
      error: error?.data?.error || error?.message || String(error),
      status: error?.status || 0,
    };
  }
}

// Feed items arrive inside encrypted room messages, but the sender is still an
// untrusted room member. Only allow direct X CDN video URLs and pbs posters.
function sanitizeItem(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = String(raw.id || '');
  if (!/^\d{5,25}$/.test(id)) return null;

  const seen = new Set();
  const variants = (Array.isArray(raw.variants) ? raw.variants : [])
    .filter((variant) => typeof variant?.url === 'string' && isHttpsHost(variant.url, 'video.twimg.com'))
    .filter((variant) => {
      if (seen.has(variant.url)) return false;
      seen.add(variant.url);
      return true;
    })
    .slice(0, 8)
    .map((variant) => ({
      url: variant.url,
      bitrate: Number(variant.bitrate) || 0,
      contentType: 'video/mp4',
    }))
    .sort((a, b) => b.bitrate - a.bitrate);
  if (!variants.length) return null;

  const poster = String(raw.poster || '');
  return {
    id,
    handle: String(raw.handle || '').replace(/[^A-Za-z0-9_]/g, '').slice(0, 30),
    text: String(raw.text || '')
      .replace(/[\u0000-\u001f\u007f]+/g, ' ')
      .trim()
      .slice(0, 1000),
    poster: isHttpsHost(poster, 'pbs.twimg.com') ? poster : '',
    aspect: sanitizeAspect(raw.aspect),
    variants,
  };
}

function sanitizeItems(list, limit = MAX_FEED_BATCH) {
  const seen = new Set();
  const out = [];
  for (const raw of Array.isArray(list) ? list : []) {
    const item = sanitizeItem(raw);
    if (!item || seen.has(item.id)) continue;
    seen.add(item.id);
    out.push(item);
    if (out.length >= limit) break;
  }
  return out;
}

function mergeQueue(current, incoming) {
  const seen = new Set(current.map((item) => item.id));
  const next = [...current];
  for (const item of incoming) {
    if (!item || seen.has(item.id)) continue;
    seen.add(item.id);
    if (next.length >= MAX_QUEUE_ITEMS) break;
    next.push(item);
  }
  return next;
}

// Insert new items directly after a known item, or append when that item is
// already gone. Every client runs this same function over the same event, so
// the resulting order is deterministic. Existing items are never dropped;
// when the queue is full, the new tail is simply not accepted.
// Implemented in ./queue.js so the ordering can be tested without a browser.

const MAX_SEARCH_QUERY = 120;

// Sync is deliberately loose: a sub-second difference is invisible when two
// people watch on separate screens, and constant hard seeks are worse than a
// little drift. Playback rate is nudged only for larger gaps, and a hard seek
// happens only when the two devices have really drifted apart.
// Watchability comes first: keep a generous window before correcting, then
// nudge gently. Only a real desync (stall, channel change) is worth a seek.
// How many seconds of the next queued video to keep buffered. Buffering is
// measured in media seconds rather than wall-clock time, so a slow link warms
// the next item for as long as it takes without stealing the current one's
// bandwidth. Ten seconds covers a channel change with time to spare.
const PREFETCH_TARGET_SECONDS = 10;
const PREFETCH_MIN_START_SECONDS = 4;

function extractTweetIds(text) {
  const ids = [];
  for (const token of String(text || '').split(/[\s,，;；]+/)) {
    const match = token.match(/\/status\/(\d{5,25})/) || token.match(/^(\d{5,25})$/);
    if (match?.[1]) ids.push(match[1]);
  }
  return [...new Set(ids)].slice(0, MAX_FEED_BATCH);
}

function Brand({ compact = false, onNavigate }) {
  return (
    <a className={`brand${compact ? ' compact' : ''}`} href="/" aria-label="WatchTogether 主页" title="返回主页"
      onClick={event => {
        if (event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) onNavigate?.();
      }}>
      <span className="brand-mark" aria-hidden="true">
        <Icon name="film" size={compact ? 15 : 18} />
      </span>
      <span className="brand-name">WatchTogether</span>
    </a>
  );
}

function ThemeToggle({ theme, onToggle }) {
  const next = theme === 'dark' ? '浅色' : '深色';
  return (
    <button
      type="button"
      className="icon-button theme-toggle"
      onClick={onToggle}
      title={`切换到${next}模式`}
      aria-label={`切换到${next}模式`}
    >
      <Icon name={theme === 'dark' ? 'sun' : 'moon'} />
    </button>
  );
}

function LoginScreen({ onLogin }) {
  const isMobile = Boolean(navigator.userAgentData?.mobile)
    || /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent)
    || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const [adminEntry, setAdminEntry] = useState(!isMobile);
  const [username, setUsername] = useState(() => (isMobile ? '' : 'admin'));
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [theme, toggleTheme] = useTheme();

  async function submit(event, value) {
    event?.preventDefault();
    const name = String(value ?? username).trim();
    if (!name) {
      setError('请输入用户名');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const account = adminEntry
        ? await loginAdmin(SERVER_URL, name, password)
        : await login(SERVER_URL, name);
      if (!account) throw new Error('登录失败');
      onLogin(account);
    } catch (err) {
      setError(`登录失败：${err.message}`);
      setBusy(false);
    }
  }

  return (
    <div className="gate">
      <header className="entry-top">
        <Brand />
        <ThemeToggle theme={theme} onToggle={toggleTheme} />
      </header>
      <main className="gate-main">
        <section className="gate-card" aria-labelledby="login-title">
          <div>
            <p className="eyebrow">WatchTogether</p>
            <h1 id="login-title">{adminEntry ? '管理员登录' : (isMobile ? '手机端登录' : '电脑端登录')}</h1>
          </div>
          <form className="form-stack" onSubmit={submit}>
            <label className="field">
              <span>用户名</span>
              <input
                className="input"
                value={username}
                onChange={(event) => setUsername(event.target.value)}
                placeholder={adminEntry ? '管理员账号' : '用户名'}
                maxLength={20}
                autoComplete="username"
                autoFocus
              />
            </label>
            {adminEntry ? (
              <label className="field">
                <span>密码</span>
                <input className="input" type="password" value={password} onChange={event => setPassword(event.target.value)} autoComplete="current-password" />
              </label>
            ) : null}
            <button className="btn primary block" type="submit" disabled={busy}>
              {busy ? '正在进入' : '进入'}
              {busy ? null : <Icon name="arrow-right" size={17} />}
            </button>
          </form>
          <button type="button" className="text-button login-alt" disabled={busy} onClick={() => {
            setAdminEntry(value => !value);
            setUsername(adminEntry ? '' : 'admin');
            setPassword('');
            setError('');
          }}>{adminEntry ? '普通用户登录' : '管理员入口'}</button>
          {error ? <p className="error" role="alert">{error}</p> : null}
        </section>
      </main>
    </div>
  );
}

function Home({ account, onLogout }) {
  const [roomId, setRoomId] = useState('');
  const [roomKey, setRoomKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [mode, setMode] = useState('shared');
  const [publicName, setPublicName] = useState('');
  const [publicRooms, setPublicRooms] = useState([]);
  const [publicError, setPublicError] = useState('');
  const [myRooms, setMyRooms] = useState([]);
  const [myRoomsError, setMyRoomsError] = useState('');
  const [myRoomsLoaded, setMyRoomsLoaded] = useState(false);
  const [listVersion, setListVersion] = useState(0);
  const [extensionId, setExtensionId] = useState(
    () => localStorage.getItem('wt:extensionId') || '',
  );
  const [computerOnline, setComputerOnline] = useState(false);
  const [computerKeyId, setComputerKeyId] = useState('');
  const [adminRooms, setAdminRooms] = useState([]);
  const [adminRoomDestroying, setAdminRoomDestroying] = useState('');
  const [adminRoomDestroyConfirm, setAdminRoomDestroyConfirm] = useState('');
  const [adminUsers, setAdminUsers] = useState([]);
  const [newUsername, setNewUsername] = useState('');
  const [userCreateError, setUserCreateError] = useState('');
  const [userCreateBusy, setUserCreateBusy] = useState(false);
  const [userDeleteBusy, setUserDeleteBusy] = useState('');
  const [userDeleteConfirm, setUserDeleteConfirm] = useState('');
  const [userDeleteError, setUserDeleteError] = useState('');
  const [homeToast, setHomeToast] = useState('');
  const [computerBusy, setComputerBusy] = useState(false);
  const [computerNotice, setComputerNotice] = useState('');
  const [computerError, setComputerError] = useState('');
  const [theme, toggleTheme] = useTheme();
  const isPublic = mode === 'public';
  const user = account.user;

  useEffect(() => {
    if (!homeToast) return undefined;
    const timer = setTimeout(() => setHomeToast(''), 2400);
    return () => clearTimeout(timer);
  }, [homeToast]);

  useEffect(() => {
    let alive = true;
    async function loadPublicRooms() {
      try {
        const response = await fetch(`${SERVER_URL}/api/rooms/public`);
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const data = await response.json();
        if (!alive) return;
        setPublicRooms(Array.isArray(data.rooms) ? data.rooms : []);
        setPublicError('');
      } catch (err) {
        if (alive) setPublicError(`公开房间列表载入失败：${err.message}`);
      }
    }
    loadPublicRooms();
    const timer = setInterval(loadPublicRooms, 15_000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [listVersion]);

  useEffect(() => {
    if (user.isComputer) return undefined;
    let alive = true;
    async function loadMyRooms() {
      try {
        const response = await fetch(`${SERVER_URL}/api/me/rooms`, {
          headers: { Authorization: `Bearer ${account.token}` },
          cache: 'no-store',
        });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const data = await response.json();
        if (!alive) return;
        setMyRooms(Array.isArray(data.rooms) ? data.rooms : []);
        setMyRoomsError('');
        setMyRoomsLoaded(true);
      } catch (err) {
        if (alive) setMyRoomsError(`我的房间加载失败：${err.message}`);
      }
    }
    void loadMyRooms();
    const timer = setInterval(loadMyRooms, 15_000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [user.isComputer, account.token, listVersion]);

  // After a fresh login, go straight back to the most recently active room.
  // The flag is set once at login and cleared here, so deliberately returning
  // home later in the same session never bounces the user back into a room.
  useEffect(() => {
    if (!myRoomsLoaded || user.isComputer) return;
    if (sessionStorage.getItem('wt:resumeOnce') !== '1') return;
    sessionStorage.removeItem('wt:resumeOnce');
    if (!myRooms.length) return;
    const latest = [...myRooms].sort(
      (a, b) => new Date(b.lastActive || 0).getTime() - new Date(a.lastActive || 0).getTime(),
    )[0];
    if (latest?.roomId) location.href = `/r/${latest.roomId}`;
  }, [myRoomsLoaded, myRooms, user.isComputer]);

  // The computer account home is a read-only console: the extension polls
  // /api/computer/rooms as its heartbeat, so this list shows exactly the rooms
  // the resolver is serving and whether it is online.
  useEffect(() => {
    if (!user.isComputer) return undefined;
    let alive = true;
    async function pollComputer() {
      const info = await getComputerKey(SERVER_URL);
      if (!alive) return;
      setComputerOnline(Boolean(info?.online));
      if (info?.keyId) setComputerKeyId(info.keyId);
      try {
        const data = await requestComputerRooms(SERVER_URL, account.token);
        if (!alive) return;
        setComputerKeyId(data?.keyId || info?.keyId || '');
        const [userResponse, roomResponse] = await Promise.all([
          fetch(`${SERVER_URL}/api/admin/users`, {
            headers: { Authorization: `Bearer ${account.token}` },
          }),
          fetch(`${SERVER_URL}/api/admin/rooms`, {
            headers: { Authorization: `Bearer ${account.token}` },
          }),
        ]);
        if (userResponse.ok) {
          const userData = await userResponse.json();
          setAdminUsers(Array.isArray(userData.users) ? userData.users : []);
        }
        if (roomResponse.ok) {
          const roomData = await roomResponse.json();
          setAdminRooms(Array.isArray(roomData.rooms) ? roomData.rooms : []);
        }
        setComputerError('');
      } catch (err) {
        if (alive) setComputerError(err.status === 403 ? '当前账号不是电脑端账号' : `房间状态读取失败：${err.message}`);
      }
    }
    pollComputer();
    const timer = setInterval(pollComputer, 5_000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [user.isComputer, account.token]);

  async function createManagedUser(event) {
    event.preventDefault();
    const username = newUsername.trim();
    setUserCreateBusy(true);
    setUserCreateError('');
    setHomeToast('正在添加用户…');
    try {
      const response = await fetch(`${SERVER_URL}/api/admin/users`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${account.token}` },
        body: JSON.stringify({ username }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error === 'username_taken' ? '这个用户名已存在' : data.error === 'bad_username' ? '用户名格式不符合要求' : data.error || `HTTP ${response.status}`);
      setAdminUsers(users => [...users, data.user].sort((a, b) => a.username.localeCompare(b.username)));
      setNewUsername('');
      setHomeToast(`已添加用户「${data.user.displayName}」`);
    } catch (err) {
      setUserCreateError(`添加用户失败：${err.message}`);
      setHomeToast(`添加用户失败：${err.message}`);
    } finally {
      setUserCreateBusy(false);
    }
  }

  async function deleteManagedUser(managedUser) {
    setUserDeleteBusy(managedUser.id);
    setUserDeleteError('');
    setHomeToast(`正在删除用户「${managedUser.displayName}」…`);
    try {
      const response = await fetch(`${SERVER_URL}/api/admin/users/${encodeURIComponent(managedUser.id)}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${account.token}` },
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error === 'computer_account' ? '电脑端账号不能删除' : data.error || `HTTP ${response.status}`);
      setAdminUsers(users => users.filter(user => user.id !== managedUser.id));
      setAdminRooms(rooms => rooms.filter(room => room.ownerUserId !== managedUser.id));
      setUserDeleteConfirm('');
      setHomeToast(`已删除用户「${managedUser.displayName}」及其拥有的房间`);
    } catch (err) {
      setUserDeleteError(`删除用户失败：${err.message}`);
      setHomeToast(`删除用户失败：${err.message}`);
    } finally {
      setUserDeleteBusy('');
    }
  }

  async function destroyAdminRoom(roomId) {
    setAdminRoomDestroying(roomId);
    setComputerError('');
    setHomeToast(`正在销毁房间 ${roomId}…`);
    try {
      const response = await fetch(`${SERVER_URL}/api/admin/rooms/${roomId}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${account.token}` },
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
      setAdminRooms(rooms => rooms.filter(room => room.roomId !== roomId));
      setAdminRoomDestroyConfirm('');
      setHomeToast(`房间 ${roomId} 已销毁`);
    } catch (err) {
      setComputerError(`销毁房间失败：${err.message}`);
      setHomeToast(`销毁房间失败：${err.message}`);
    } finally {
      setAdminRoomDestroying('');
    }
  }

  async function pairComputer() {
    setComputerBusy(true);
    setComputerNotice('');
    setComputerError('');
    setHomeToast('正在连接电脑端扩展…');
    try {
      await pairComputerExtension(extensionId, {
        serverUrl: SERVER_URL,
        agentUrl: AGENT_URL,
        computerToken: account.token,
      });
      localStorage.setItem('wt:extensionId', extensionId.trim());
      setComputerNotice('已连接。扩展会保持在线，自动服务所有房间。');
      setHomeToast('电脑端扩展已连接');
    } catch (err) {
      setComputerError(`配对失败：${err.message}`);
      setHomeToast(`配对失败：${err.message}`);
    } finally {
      setComputerBusy(false);
    }
  }

  async function createRoom() {
    setBusy(true);
    setError('');
    try {
      const response = await fetch(`${SERVER_URL}/api/rooms`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${account.token}`,
        },
        body: JSON.stringify({
          mode,
          ...(isPublic ? { name: publicName.trim() } : {}),
        }),
      });
      if (!response.ok) {
        throw new Error(response.status === 401 ? '登录已失效，请重新登录' : `HTTP ${response.status}`);
      }
      const data = await response.json();
      // The owner token is the only proof of ownership. Keep it in this
      // browser so the room can be renamed or destroyed after a reload.
      if (data.ownerToken) {
        localStorage.setItem(`wt:owner:${data.roomId}`, data.ownerToken);
      }
      const key = isPublic ? publicRoomKey(data.roomId) : generateRoomKey();
      // Room keys live only in this tab (sessionStorage) and, for private
      // rooms, in the invite-link fragment. They are never written to
      // localStorage: a long-lived cache would let a reused room id decrypt
      // into a stale, wrong key and silently fail.
      sessionStorage.setItem(`wt:key:${data.roomId}`, key);
      // Hand the key to the always-online computer before leaving for the
      // room. This is best effort; the room page retries if it fails.
      if (!user.isComputer) {
        const delivery = await deliverRoomKeyToComputer(
          data.roomId,
          key,
          data.ownerToken || '',
          account.token,
        );
        if (!delivery.ok) {
          sessionStorage.setItem(
            `wt:computer-pending:${data.roomId}`,
            delivery.error || 'pending',
          );
        }
      }
      location.href = isPublic
        ? `/r/${data.roomId}`
        : `/r/${data.roomId}#k=${key}`;
    } catch (err) {
      setError(`创建失败：${err.message}`);
      setBusy(false);
    }
  }

  function joinRoom(event) {
    event.preventDefault();
    const id = roomId.trim().toUpperCase();
    if (!/^[A-Z0-9]{6}$/.test(id)) {
      setError('房间号是 6 位字母数字');
      return;
    }
    const key = roomKey.trim();
    if (key) sessionStorage.setItem(`wt:key:${id}`, key);
    else sessionStorage.removeItem(`wt:key:${id}`);
    // A public room derives its key from the room ID on the room page; a
    // private room without a key will ask for one there.
    location.href = `/r/${id}`;
  }

  function joinPublic(room) {
    sessionStorage.removeItem(`wt:key:${room.roomId}`);
    location.href = `/r/${room.roomId}`;
  }

  return (
    <div className="entry">
      <header className="entry-top">
        <Brand />
        <div className="entry-account">
          <span className="account-chip" title="当前账号">
            {user.displayName}
            {user.isComputer ? <small>电脑端</small> : null}
          </span>
          <button type="button" className="icon-button" onClick={onLogout} title="退出登录" aria-label="退出登录">
            <Icon name="x" size={16} />
          </button>
          <ThemeToggle theme={theme} onToggle={toggleTheme} />
        </div>
      </header>

      <main className="entry-main">
        <section className="entry-copy">
          <p className="eyebrow">远程同步放映</p>
          <h1>一台电脑解析，<br />所有设备同看</h1>
          <p className="entry-lede">
            Chrome 扩展从 X 取视频、搜索和推荐流。房间消息
            <span className="term">端到端加密</span>，视频直连 X CDN，不经过服务器。
          </p>
          <ol className="steps">
            <li>电脑端用预设账号登录，在主页配对扩展一次，之后保持在线</li>
            <li>创建房间，电脑端自动接管视频解析和队列</li>
            <li>一起看时把链接发给对方，播放与进度保持同步</li>
          </ol>
        </section>

        {user.isAdmin ? (
          <section className="entry-card" aria-labelledby="computer-card-title">
            <div className="entry-card-head">
              <h2 id="computer-card-title">电脑端</h2>
              <span className="meta">{computerOnline ? '在线' : '离线'}</span>
            </div>

            <p className="entry-note">
              <Icon name="monitor" size={14} />
              只负责在线解析，不占观看席位。配对一次后扩展保持在线，创建房间时自动接管，不用再打开房间页。
            </p>

            <label className="field">
              <span>扩展 ID</span>
              <input
                className="input"
                value={extensionId}
                onChange={(event) => setExtensionId(event.target.value.trim())}
                placeholder="abcdefghijklmnop"
                autoComplete="off"
                spellCheck={false}
              />
            </label>
            <button
              className="btn primary block"
              type="button"
              onClick={pairComputer}
              disabled={computerBusy}
            >
              {computerBusy ? '正在连接' : '连接电脑端扩展'}
            </button>

            {computerNotice ? <p className="panel-note">{computerNotice}</p> : null}
            {computerError ? <p className="error" role="alert">{computerError}</p> : null}

            <div className="computer-rooms">
              <div className="computer-rooms-head">
                <span>所有房间</span>
                <span className="meta">{adminRooms.length}</span>
              </div>
              {adminRooms.length ? (
                <div className="computer-room-list">
                  {adminRooms.map((room) => (
                    <article className="public-card admin-room-card" key={room.roomId}>
                      <div className="public-card-copy">
                        <strong className="mono">{room.roomId}</strong>
                        <span className="public-meta">
                          <span className={`room-mode-pill mode-${room.mode || 'shared'}`}>{ROOM_MODE_LABEL[room.mode] || room.mode || '房间'}</span>
                          <span>{room.visibility === 'public' ? (room.name || '公开房间') : '私密房间'}</span>
                          <span>{room.participants}/{room.capacity} 人</span>
                          <span className={room.agentConnected ? 'public-live' : ''}>
                            {room.agentConnected ? '解析中' : '等待连接'}
                          </span>
                        </span>
                        <span className="public-meta">
                          <span>房主 {room.ownerName || '未知'}</span>
                          <span>{formatRelativeTime(room.lastActive)}</span>
                        </span>
                      </div>
                      {adminRoomDestroyConfirm === room.roomId ? (
                        <div className="button-row">
                          <button className="btn danger" type="button" disabled={Boolean(adminRoomDestroying)} onClick={() => destroyAdminRoom(room.roomId)}>
                            {adminRoomDestroying === room.roomId ? '正在销毁' : '确认销毁'}
                          </button>
                          <button className="btn secondary" type="button" onClick={() => setAdminRoomDestroyConfirm('')}>取消</button>
                        </div>
                      ) : (
                        <button className="text-button queue-remove" type="button" onClick={() => setAdminRoomDestroyConfirm(room.roomId)}>销毁房间</button>
                      )}
                    </article>
                  ))}
                </div>
              ) : (
                <p className="panel-note">
                  还没有房间。任何人创建房间后都会出现在这里。
                </p>
              )}
            </div>

            <div className="computer-rooms">
              <div className="computer-rooms-head">
                <span>用户管理</span>
                <span className="meta">{adminUsers.length}</span>
              </div>
              <form className="form-stack" onSubmit={createManagedUser}>
                <label className="field">
                  <span>新用户名</span>
                  <input className="input" value={newUsername} onChange={event => setNewUsername(event.target.value)} maxLength={20} autoComplete="off" />
                </label>
                <button className="btn secondary block" type="submit" disabled={userCreateBusy || !newUsername.trim()}>
                  {userCreateBusy ? '正在添加' : '添加用户'}
                </button>
              </form>
              {userCreateError ? <p className="error" role="alert">{userCreateError}</p> : null}
              {userDeleteError ? <p className="error" role="alert">{userDeleteError}</p> : null}
              <div className="computer-room-list">
                {adminUsers.map(managedUser => (
                  <div className="public-card admin-user-card" key={managedUser.id}>
                    <div className="public-card-copy">
                      <strong>{managedUser.displayName}</strong>
                      <span className="meta">{managedUser.username}</span>
                    </div>
                    {userDeleteConfirm === managedUser.id ? (
                      <div className="button-row">
                        <button className="btn danger" type="button" disabled={userDeleteBusy === managedUser.id} onClick={() => deleteManagedUser(managedUser)}>
                          {userDeleteBusy === managedUser.id ? '正在删除' : '确认删除'}
                        </button>
                        <button className="btn secondary" type="button" onClick={() => setUserDeleteConfirm('')}>取消</button>
                      </div>
                    ) : (
                      <button className="text-button queue-remove" type="button" onClick={() => setUserDeleteConfirm(managedUser.id)}>删除用户</button>
                    )}
                  </div>
                ))}
              </div>
            </div>

            <p className="entry-note">
              <Icon name="lock" size={14} />
              房间密钥在房主浏览器里包装后交给服务器，扩展本地解包；服务器看不到密钥。
              {computerKeyId ? <> 当前公钥 <code>{computerKeyId}</code></> : null}
            </p>
          </section>
        ) : (
        <section className="entry-card" aria-labelledby="entry-card-title">
          <div className="entry-card-head">
            <h2 id="entry-card-title">进入放映</h2>
            <span className="meta">
              {isPublic ? '公开房间' : mode === 'solo' ? '单人房间' : '端到端加密'}
            </span>
          </div>

          <form onSubmit={joinRoom} className="form-stack join-first">
            <label className="field">
              <span>加入房间</span>
              <input
                className="input"
                value={roomId}
                onChange={(event) => setRoomId(event.target.value.toUpperCase())}
                placeholder="6 位房间号，例如 ABC234"
                maxLength={6}
                autoCapitalize="characters"
                autoComplete="off"
                spellCheck={false}
              />
            </label>
            <label className="field">
              <span>房间密钥（私人房间）</span>
              <input
                className="input"
                value={roomKey}
                onChange={(event) => setRoomKey(event.target.value)}
                placeholder="公开房间可留空，邀请链接里是 #k= 后面那段"
                autoComplete="off"
                spellCheck={false}
              />
            </label>
            <button className="btn secondary block" type="submit">加入房间</button>
          </form>

          {error ? <p className="error" role="alert">{error}</p> : null}

          <div className="rule"><span>或创建新房间</span></div>

          <div className="mode-picker" role="radiogroup" aria-label="房间类型">
            <button
              type="button"
              role="radio"
              aria-checked={mode === 'solo'}
              className={`mode-option ${mode === 'solo' ? 'selected' : ''}`}
              onClick={() => setMode('solo')}
            >
              <strong>私人房间</strong>
              <small>仅自己使用；电脑端提供视频队列</small>
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={mode === 'shared'}
              className={`mode-option ${mode === 'shared' ? 'selected' : ''}`}
              onClick={() => setMode('shared')}
            >
              <strong>一起看</strong>
              <small>凭邀请链接加入，最多 {ROOM_CAPACITY} 人同步</small>
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={isPublic}
              className={`mode-option ${isPublic ? 'selected' : ''}`}
              onClick={() => setMode('public')}
            >
              <strong>公开房间</strong>
              <small>列在主页，凭房间号加入 · 内容不保密</small>
            </button>
          </div>

          {isPublic ? (
            <label className="field">
              <span>房间名称</span>
              <input
                className="input"
                value={publicName}
                onChange={(event) => setPublicName(event.target.value)}
                placeholder="例如 周五夜场"
                maxLength={40}
              />
            </label>
          ) : null}

          {mode === 'solo' ? (
            <p className="entry-note">
              <Icon name="monitor" size={14} />
              只有你能进入。电脑端会自动接管视频队列，不用再打开房间页。
            </p>
          ) : null}

          <button className="btn primary block" onClick={createRoom} disabled={busy}>
            {busy ? '正在创建' : isPublic ? '创建公开房间' : mode === 'solo' ? '创建私人房间' : '创建房间'}
            {busy ? null : <Icon name="arrow-right" size={17} />}
          </button>

          <p className="entry-note">
            <Icon name="lock" size={14} />
            私人房间的密钥只留在链接的 # 片段里；给电脑端的只有包装后的密文
          </p>
        </section>
        )}
      </main>

      {!user.isComputer ? (
        <section className="entry-public" aria-labelledby="my-rooms-title">
          <div className="public-head">
            <div>
              <h2 id="my-rooms-title">我的房间</h2>
              <p className="public-note">显示你创建或加入且仍有效的房间；暂停或无人活动满 30 分钟后会自动销毁。</p>
            </div>
            <button type="button" className="text-button" onClick={() => setListVersion(value => value + 1)}>
              <Icon name="refresh" size={15} />
              刷新
            </button>
          </div>
          {myRoomsError ? <p className="error" role="alert">{myRoomsError}</p> : null}
          {myRooms.length ? (
            <div className="public-grid">
              {myRooms.map(room => (
                <article className="public-card" key={room.roomId}>
                  <div className="public-card-copy">
                    <strong>{room.visibility === 'public' ? (room.name || '公开房间') : room.roomId}</strong>
                    <span className="public-meta">
                      <span className="mono">{room.roomId}</span>
                      <span className={`room-mode-pill mode-${room.mode || 'shared'}`}>{ROOM_MODE_LABEL[room.mode] || '房间'}</span>
                      <span>{room.isOwner ? '我创建的' : '我加入的'}</span>
                      <span>{room.participants}/{room.capacity} 人</span>
                    </span>
                    <span className="public-meta"><span>{formatRelativeTime(room.lastActive)}有活动</span></span>
                  </div>
                  <button type="button" className="btn primary" onClick={() => { location.href = `/r/${room.roomId}`; }}>
                    继续观看
                  </button>
                </article>
              ))}
            </div>
          ) : (
            <div className="public-empty empty-cta">
              <span>还没有有效房间。创建一个，或输入房间号加入。</span>
              <button
                type="button"
                className="btn secondary"
                onClick={() => document.querySelector('.entry-card')?.scrollIntoView({ behavior: 'smooth', block: 'center' })}
              >
                创建或加入
              </button>
            </div>
          )}
        </section>
      ) : null}

      <section className="entry-public" aria-labelledby="public-rooms-title">
        <div className="public-head">
          <div>
            <h2 id="public-rooms-title">公开房间</h2>
            <p className="public-note">
              房间号就是钥匙，任何人都能加入。需要私密时请创建私人房间。
            </p>
          </div>
          <button
            type="button"
            className="text-button"
            onClick={() => setListVersion((value) => value + 1)}
          >
            <Icon name="refresh" size={15} />
            刷新
          </button>
        </div>

        {publicError ? <p className="error" role="alert">{publicError}</p> : null}

        {publicRooms.length ? (
          <div className="public-grid">
            {publicRooms.map((room) => (
              <article className="public-card" key={room.roomId}>
                <div className="public-card-copy">
                  <strong>{room.name || '未命名放映'}</strong>
                  <span className="public-meta">
                    <span className="mono">{room.roomId}</span>
                    <span>{room.participants}/{room.capacity} 人</span>
                    <span className={room.agentConnected ? 'public-live' : ''}>
                      {room.agentConnected ? '解析端在线' : '解析端离线'}
                    </span>
                  </span>
                </div>
                <button
                  type="button"
                  className="btn secondary"
                  onClick={() => joinPublic(room)}
                >
                  加入
                </button>
              </article>
            ))}
          </div>
        ) : (
          <div className="public-empty empty-cta">
            <span>现在没有公开房间。</span>
            <button
              type="button"
              className="btn secondary"
              onClick={() => {
                setMode('public');
                document.querySelector('.entry-card')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
              }}
            >
              创建一个
            </button>
          </div>
        )}
      </section>

      <footer className="entry-foot">
        <span>视频直连 video.twimg.com，不被本应用代理</span>
        <details className="quiet-details entry-conn">
          <summary>连接信息</summary>
          <p className="fineprint">
            服务器 <code>{SERVER_URL}</code><br />
            电脑端代理 <code>{AGENT_URL}</code>
          </p>
        </details>
      </footer>
      {homeToast ? <FloatingToast message={homeToast} onDismiss={() => setHomeToast('')} /> : null}
    </div>
  );
}

function Room({ roomId, account, onLogout }) {
  const user = account.user;
  // The preset computer account is the resolver; every other account watches.
  const role = user.isComputer ? 'host' : 'viewer';
  const name = user.displayName;
  const [roomKey, setRoomKey] = useState(() => {
    const fromHash = keyFromHash();
    if (fromHash) sessionStorage.setItem(`wt:key:${roomId}`, fromHash);
    // Explicitly do not fall back to localStorage: older builds cached room
    // keys there, but a reused room id could revive a stale key. A private
    // room re-unlocks via its invite-link fragment.
    return fromHash
      || sessionStorage.getItem(`wt:key:${roomId}`)
      || '';
  });
  const [manualKey, setManualKey] = useState('');
  const [keyReady, setKeyReady] = useState(false);
  const [keyError, setKeyError] = useState('');
  const [roomInfo, setRoomInfo] = useState(null);
  const [roomInfoState, setRoomInfoState] = useState('loading');
  const [roomInfoRetry, setRoomInfoRetry] = useState(0);

  const [joined, setJoined] = useState(false);
  const [joinConnecting, setJoinConnecting] = useState(false);
  const [roomState, setRoomState] = useState('idle');
  const [clockState, setClockState] = useState('unknown');
  const [hostPlayback, setHostPlayback] = useState(() => localStorage.getItem('wt:hostPlayback') !== 'off');
  const localPlaybackEnabled = role !== 'host' || hostPlayback;
  const localPlaybackEnabledRef = useRef(localPlaybackEnabled);
  localPlaybackEnabledRef.current = localPlaybackEnabled;
  const [participants, setParticipants] = useState([]);
  const [agentConnected, setAgentConnected] = useState(false);
  const [toastMessage, setToastMessage] = useState('');
  const setStatus = useCallback((message) => {
    const text = String(message || '');
    // Progress and playback state remain available to the app but do not
    // generate repetitive popups over the room.
    const routine = /^(正在|已连接|等待电脑端|已暂停|正在同步播放|正在播放|声音已开启|已静音)/.test(text);
    setToastMessage(routine ? '' : text);
  }, []);
  const [decryptFailures, setDecryptFailures] = useState(0);
  const [theme, toggleTheme] = useTheme();

  const [chat, setChat] = useState([]);
  const [chatInput, setChatInput] = useState('');
  const [envelopes, setEnvelopes] = useState([]);

  const [currentItem, setCurrentItem] = useState(null);
  const [playback, setPlayback] = useState(null);
  const [variantIndex, setVariantIndex] = useState(0);
  // Mobile browsers block unmuted autoplay until the page has been touched.
  // We fall back to muted playback (picture immediately) and show a button
  // that turns sound on with the first real tap.
  const [autoplayBlocked, setAutoplayBlocked] = useState(false);
  const [soundPrompt, setSoundPrompt] = useState(false);
  const [isMuted, setIsMuted] = useState(false);
  const [mediaError, setMediaError] = useState('');
  const [mediaRetry, setMediaRetry] = useState(0);
  const [videoAspect, setVideoAspect] = useState(16 / 9);
  const [positionMs, setPositionMs] = useState(0);
  const [duration, setDuration] = useState(0);
  // End (seconds) of the buffered range that covers the playhead, shown behind
  // the seek track so the viewer can see where a drag will land instantly.
  const [bufferedEnd, setBufferedEnd] = useState(0);
  const [buffering, setBuffering] = useState(false);
  // Loading covers the gap before the browser has buffered enough to start a
  // new source; buffering covers a stall after playback began. Both share the
  // same overlay so a slow link never looks like a frozen player.
  const [loading, setLoading] = useState(false);
  const [debugVisible, setDebugVisible] = useState(
    () => new URLSearchParams(window.location.search).has('debug'),
  );
  const [debugStats, setDebugStats] = useState(null);
  const [qualityPref, setQualityPref] = useState(
    () => (localStorage.getItem('wt:quality') === 'data' ? 'data' : 'auto'),
  );
  const [moreOpen, setMoreOpen] = useState(false);
  const [bulkOpen, setBulkOpen] = useState(false);
  const [bulkBusy, setBulkBusy] = useState(false);
  const [dialogError, setDialogError] = useState('');
  const [confirmation, setConfirmation] = useState(null);
  const [confirmBusy, setConfirmBusy] = useState(false);
  const [requestFeedback, setRequestFeedback] = useState(null);
  const [exploreNextBusy, setExploreNextBusy] = useState(false);
  const lastDiscoveryRef = useRef(null);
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
    recommendMemoryRef.current = loadRecommendationMemory(user.id, roomId);
  }
  const autoRefillSupportedRef = useRef(true);
  const recommendScopeRef = useRef(`${user.id}:${roomId}`);
  const actionBusyRef = useRef(false);
  const [controlsAwake, setControlsAwake] = useState(true);
  const [queue, setQueue] = useState([]);
  const [queueCursor, setQueueCursor] = useState(-1);
  const [queueManaging, setQueueManaging] = useState(false);
  const [sideTab, setSideTab] = useState('discover');
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchBusy, setSearchBusy] = useState(false);
  const [favorites, setFavorites] = useState(() => loadFavorites(user.id));
  const [topics, setTopics] = useState(() => loadTopics(user.id));
  const [seenRevision, setSeenRevision] = useState(0);
  const favoritesRef = useRef(favorites);
  favoritesRef.current = favorites;
  const topicsRef = useRef(topics);
  topicsRef.current = topics;
  const [topicsEditing, setTopicsEditing] = useState(false);
  const [topicDraft, setTopicDraft] = useState('');
  // Account library: favorites and keyword shortcuts sealed with the built-in
  // fixed key and stored as ciphertext per account, so every device reads the
  // same records without any unlock step.
  const [libraryMeta, setLibraryMeta] = useState(() => loadLibraryMeta(user.id));
  const [libraryState, setLibraryState] = useState('idle');
  const [libraryError, setLibraryError] = useState('');
  const [libraryBusy, setLibraryBusy] = useState(false);
  const librarySyncedRef = useRef({ favorites: '', topics: '', seen: '' });
  const libraryRunRef = useRef(0);
  const libraryBootRef = useRef('');
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [theater, setTheater] = useState(false);
  const isPublicRoom = roomInfo?.visibility === 'public';
  const isSoloRoom = roomInfo?.mode === 'solo';
  const soloRoomRef = useRef(true);
  soloRoomRef.current = !roomInfo || isSoloRoom;
  // The resolver is a participant on the wire but not a person in the room.
  // Deduplicate the owner's own devices by account, not by tab.
  const viewers = new Map();
  for (const participant of participants) {
    if (participant.isComputer) continue;
    viewers.set(participant.userId || participant.clientId, participant);
  }
  const people = [...viewers.values()];
  const capacity = isSoloRoom ? 1 : ROOM_CAPACITY;

  const [ownerToken, setOwnerToken] = useState(
    () => localStorage.getItem(`wt:owner:${roomId}`) || '',
  );
  const [roomClosed, setRoomClosed] = useState(false);
  const [manageName, setManageName] = useState('');
  const [manageBusy, setManageBusy] = useState(false);
  const [manageError, setManageError] = useState('');
  const [confirmDestroy, setConfirmDestroy] = useState(false);
  const [membersOpen, setMembersOpen] = useState(false);

  const [tweetId, setTweetId] = useState('');
  const [bulkLinks, setBulkLinks] = useState('');
  const [computerDelivery, setComputerDelivery] = useState('');

  const socketRef = useRef(null);
  const joinedRef = useRef(false);
  const autoJoinKeyRef = useRef('');
  const membersMenuRef = useRef(null);
  const cipherRef = useRef(null);
  const videoRef = useRef(null);
  const playerRef = useRef(null);
  const currentItemRef = useRef(null);
  const playbackRef = useRef(null);
  const offsetRef = useRef(0);
  const clockSamplesRef = useRef([]);
  const clockSampleAtRef = useRef(0);
  const clockPingRef = useRef(0);
  const clockTimersRef = useRef(new Set());
  const correctionRef = useRef({});
  const followPendingRef = useRef(false);
  const replayingRef = useRef(false);
  const mediaProgressRef = useRef({ position: 0, at: 0 });
  const [mediaSample, setMediaSample] = useState({ paused: true, seeking: false, advancing: false, drift: Infinity });
  const [following, setFollowing] = useState(false);
  const autoplayBlockedRef = useRef(false);
  autoplayBlockedRef.current = autoplayBlocked;
  const clockRttRef = useRef(0);
  const bufferingRef = useRef(false);
  const debugVisibleRef = useRef(debugVisible);
  debugVisibleRef.current = debugVisible;
  const controlsTimerRef = useRef(0);
  const moreMenuRef = useRef(null);
  const seenRef = useRef(new Set());
  const sendChainRef = useRef(Promise.resolve());
  const seekingRef = useRef(false);
  const seekValueRef = useRef(0);
  const seekCommittedRef = useRef({ value: null, at: 0 });
  const seekInputRef = useRef(null);
  const pointerActiveRef = useRef(false);
  const seekFallbackTimerRef = useRef(null);
  // While a finger is on the bar, throttle real media seeks to already-buffered
  // positions so the picture tracks the thumb without a flood of network seeks.
  const seekLiveRef = useRef({ at: 0, value: null });
  // Snapshot of the playhead-carried buffered range end for the buffer overlay.
  const bufferedRangeEndRef = useRef(0);
  // Debounces the room playback broadcast after a commit so a fast key-repeat
  // scrub coalesces into one PLAYBACK carrying the last landed position.
  const seekBroadcastTimerRef = useRef(null);
  // Debounces the keyboard commit itself: a held arrow key steps onSeek many
  // times, but the picture and the room only need the final landed position.
  const seekKeyDebounceRef = useRef(null);
  // Our own latest playback anchor. A remote broadcast anchored clearly before
  // it (a pre-seek or pre-pause position) must not yank the picture backwards.
  const localAnchorRef = useRef({ at: 0, anchorServerMs: 0 });
  // New items get a few seconds to settle before automatic repositioning.
  const startGraceUntilRef = useRef(0);
  const queueRef = useRef([]);
  const queueCursorRef = useRef(-1);
  const autoFeedSuppressedItemRef = useRef('');
  const initialQueueRoomRef = useRef('');
  const discoveryRequestsRef = useRef(new Set());
  const ignoredDiscoveryRef = useRef(new Set());
  const userSeenRef = useRef(null);
  if (!userSeenRef.current) userSeenRef.current = loadUserSeen(user.id, roomId);
  const peerSeenRef = useRef(new Map());
  // Playback time accumulated on the current item; one full second marks it seen.
  const watchProgressRef = useRef({ itemId: '', ms: 0, lastAt: 0, lastPosition: 0, done: false });
  const seenBroadcastTimerRef = useRef(null);
  const presenceUsersRef = useRef(new Set());
  const searchRequestIdRef = useRef('');
  const searchPendingRef = useRef(false);
  const searchTimeoutRef = useRef(null);
  const agentConnectedRef = useRef(false);
  const roomClosedRef = useRef(false);
  const suppressClickRef = useRef(0);
  const roleRef = useRef(role);
  const soundEnabledRef = useRef(false);
  const userMutedRef = useRef(false);
  const chatListRef = useRef(null);
  const clientIdRef = useRef(getOrCreate('wt:clientId', () => randomId('c-')));
  const sessionIdRef = useRef(getOrCreate('wt:sessionId', () => randomId('s-')));
  const clientSeqRef = useRef(Number(sessionStorage.getItem('wt:clientSeq') || 0));

  const roomSyncRef = useRef(createRoomState());
  const intentClockRef = useRef(null);
  const recommendClockRef = useRef(null);
  if (!intentClockRef.current) intentClockRef.current = createIntentClock(`${clientIdRef.current}/${sessionIdRef.current}`);
  const signalIngressRef = useRef(serialIngress());
  const peerStatusRef = useRef(new Map());
  const signalSeenRef = useRef(new Map());
  const participantsRef = useRef(participants);
  participantsRef.current = participants;
  const recoveryRef = useRef(null);
  const waitRef = useRef(null);
  const futureStartRef = useRef(0);
  const completedAdvancesRef = useRef(new Set());
  const signalBusyRef = useRef(false);
  const statusSentRef = useRef({ at: 0, key: '' });
  const expectedSourceRef = useRef('');
  const [, setPeerStatusTick] = useState(0);

  useEffect(() => {
    roleRef.current = role;
  }, [role]);

  useEffect(() => {
    if (!membersOpen) return undefined;
    function closeOnOutside(event) {
      if (!membersMenuRef.current?.contains(event.target)) setMembersOpen(false);
    }
    function closeOnEscape(event) {
      if (event.key === 'Escape') setMembersOpen(false);
    }
    document.addEventListener('pointerdown', closeOnOutside);
    document.addEventListener('keydown', closeOnEscape);
    return () => {
      document.removeEventListener('pointerdown', closeOnOutside);
      document.removeEventListener('keydown', closeOnEscape);
    };
  }, [membersOpen]);

  useEffect(() => {
    if (roomInfoState !== 'ready') return;
    setManageName(roomInfo?.name || '');
  }, [roomInfoState, roomInfo?.name]);

  useEffect(() => {
    if (keyFromHash()) {
      history.replaceState(null, '', location.pathname + location.search);
    }
    // One-time migration: older builds cached room keys in localStorage under
    // wt:key:*/wt:solo-key:*. They are gone now — a reused room id could
    // otherwise revive a stale key. Sweep them once so the hazard never
    // survives an upgrade. Nothing writes these namespaces to localStorage
    // anymore.
    try {
      const stale = [];
      for (let index = 0; index < localStorage.length; index += 1) {
        const keyName = localStorage.key(index);
        if (keyName && (keyName.startsWith('wt:key:') || keyName.startsWith('wt:solo-key:'))) {
          stale.push(keyName);
        }
      }
      for (const keyName of stale) localStorage.removeItem(keyName);
    } catch {
      // localStorage may be unavailable; the reads below also ignore it.
    }
  }, []);

  // Public rooms have no secret link: the key is derived from the room number.
  // Ask the server whether this room is public before demanding a key.
  useEffect(() => {
    let alive = true;
    setRoomInfoState('loading');
    fetch(`${SERVER_URL}/api/rooms/${roomId}`)
      .then((response) => (response.ok ? response.json() : null))
      .then((data) => {
        if (!alive) return;
        if (!data) {
          setRoomInfoState('error');
          return;
        }
        setRoomInfo(data);
        setRoomInfoState('ready');
        if (data.visibility === 'public') {
          // Always derive and overwrite: a stale key from sessionStorage (for
          // example a room id reused after deletion) would silently fail to
          // decrypt a public room.
          const key = publicRoomKey(roomId);
          sessionStorage.setItem(`wt:key:${roomId}`, key);
          setRoomKey(key);
        }
      })
      .catch(() => {
        if (alive) setRoomInfoState('error');
      });
    return () => {
      alive = false;
    };
  }, [roomId, roomInfoRetry]);

  // The room owner re-delivers the room key whenever the computer's current
  // keypair differs from the one this room remembers. That covers a fresh
  // room, an extension reinstall, and a computer that was offline at creation.
  const computerDeliveryBusyRef = useRef(false);
  useEffect(() => {
    if (!ownerToken || !roomKey || roomInfoState !== 'ready' || user.isComputer) {
      return undefined;
    }
    let alive = true;
    (async () => {
      const info = await getComputerKey(SERVER_URL);
      if (!alive) return;
      if (!info?.publicKey) {
        setComputerDelivery('电脑端还没有登记公钥');
        return;
      }
      if (info.keyId === (roomInfo?.computerKeyId || '')) {
        sessionStorage.removeItem(`wt:computer-pending:${roomId}`);
        setComputerDelivery('ready');
        return;
      }
      if (computerDeliveryBusyRef.current) return;
      computerDeliveryBusyRef.current = true;
      setComputerDelivery('delivering');
      try {
        const result = await deliverRoomKeyToComputer(roomId, roomKey, ownerToken, account.token);
        if (!alive) return;
        if (result.ok) {
          sessionStorage.removeItem(`wt:computer-pending:${roomId}`);
          setComputerDelivery('ready');
          setRoomInfoRetry((value) => value + 1);
        } else {
          setComputerDelivery(result.error || '交付失败');
        }
      } finally {
        computerDeliveryBusyRef.current = false;
      }
    })();
    return () => {
      alive = false;
    };
  }, [
    ownerToken,
    roomKey,
    roomInfoState,
    roomInfo?.computerKeyId,
    roomId,
    account.token,
    user.isComputer,
  ]);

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
    if (!toastMessage) return undefined;
    const timer = setTimeout(() => setToastMessage(''), toastMessage.length > 120 ? 3600 : 2400);
    return () => clearTimeout(timer);
  }, [toastMessage]);

  useEffect(() => {
    if (!theater) return undefined;
    const previous = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = previous;
    };
  }, [theater]);

  useEffect(() => {
    let alive = true;
    if (!roomKey) return undefined;
    setKeyError('');
    createCipher(roomKey, roomId)
      .then((cipher) => {
        if (!alive) return;
        cipherRef.current = cipher;
        setKeyReady(true);
      })
      .catch((err) => {
        if (!alive) return;
        cipherRef.current = null;
        setKeyReady(false);
        setKeyError(`房间密钥无效：${err.message}`);
      });
    return () => {
      alive = false;
    };
  }, [roomKey, roomId]);

  useEffect(() => () => {
    clearTimeout(futureStartRef.current);
    clearTimeout(recommendTimeoutRef.current);
    clearTimeout(recommendExpiryRef.current);
    waitRef.current = null;
    recoveryRef.current = null;
    if (seenBroadcastTimerRef.current) clearTimeout(seenBroadcastTimerRef.current);
    socketRef.current?.disconnect();
  }, []);

  // Candidate batches and their cooldowns belong to one account in one room.
  // Switching either starts from a clean slate; history replay then rebuilds
  // only the batches that are still alive.
  useEffect(() => {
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
    autoRefillSupportedRef.current = true;
    recommendClockRef.current = null;
    clearRecommendTimeout();
    clearTimeout(recommendExpiryRef.current);
    recommendExpiryRef.current = null;
    recommendMemoryRef.current = loadRecommendationMemory(user.id, roomId);
    commitRecommendation(createRecommendationState());
  }, [roomId, user.id]);

  // If the requesting tab leaves before the extension answers, peers would stay
  // on "正在找" forever. The requester keeps its own sealed-event timeout (which
  // also turns off auto refill for an outdated extension); everyone else clears
  // the stale loading state just after the request TTL.
  useEffect(() => {
    clearTimeout(recommendExpiryRef.current);
    recommendExpiryRef.current = null;
    const state = recommendation;
    if (state.status !== 'loading' || !state.expiresAt) return undefined;
    if (state.requester === clientIdRef.current) return undefined;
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
    const state = recommendationRef.current;
    if (!state.items.length || !state.batchId || sideTab !== 'discover') return;
    if (window.innerWidth <= 1020 && !drawerOpen) return;
    const key = `${state.batchId}:${state.items.map(item => item.id).join(',')}`;
    if (recommendExposureRef.current === key) return;
    recommendExposureRef.current = key;
    saveRecommendationMemoryState(
      recordRecommendationExposure(recommendMemoryRef.current, state.items, Date.now()),
    );
  }, [recommendation.items, recommendation.batchId, sideTab, drawerOpen]);

  useEffect(() => {
    const list = chatListRef.current;
    if (list) list.scrollTop = list.scrollHeight;
  }, [chat.length]);

  function serverNow() {
    return Date.now() + offsetRef.current;
  }

  function pingClock() {
    return new Promise(resolve => {
    const id = ++clockPingRef.current;
    const socket = socketRef.current;
    if (!socket || !socket.connected) {
      clockSampleAtRef.current = 0;
      setClockState('stale');
      resolve(false);
      return;
    }
    const t0 = Date.now();
    const timer = setTimeout(() => {
      clockTimersRef.current.delete(timer);
      if (id === clockPingRef.current && socket === socketRef.current) {
        clockSampleAtRef.current = 0;
        setClockState('stale');
      }
      resolve(false);
    }, 5500);
    clockTimersRef.current.add(timer);
    socket.emit('time:ping', { t0, playing: playbackRef.current?.paused === false }, (response) => {
      clearTimeout(timer);
      clockTimersRef.current.delete(timer);
      if (id !== clockPingRef.current || socket !== socketRef.current || !socket.connected || Date.now() - t0 >= 5500) { resolve(false); return; }
      if (!response || !Number.isFinite(response.tServer)) {
        clockSampleAtRef.current = 0;
        setClockState('stale');
        resolve(false);
        return;
      }
      const rtt = Date.now() - t0;
      const offset = response.tServer - (t0 + Date.now()) / 2;
      // A single round trip can be queued behind other traffic. Keep a few
      // recent samples and trust the fastest one, which is the least biased by
      // jitter, instead of letting one slow reply move the whole room clock.
      const samples = clockSamplesRef.current;
      samples.push({ offset, rtt, at: Date.now() });
      while (samples.length > 6) samples.shift();
      const fresh = samples.filter((sample) => Date.now() - sample.at < 90_000);
      const best = (fresh.length ? fresh : samples).reduce(
        (a, b) => (b.rtt < a.rtt ? b : a),
      );
      clockSamplesRef.current = fresh;
      clockRttRef.current = best.rtt;
      offsetRef.current = best.offset;
      clockSampleAtRef.current = Date.now();
      setClockState('fresh');
      resolve(true);
      applyPlayback(playbackRef.current);
    });
    });
  }

  useEffect(() => {
    const timer = setInterval(pingClock, 15_000);
    return () => {
      clearInterval(timer);
      clockPingRef.current += 1;
      for (const pending of clockTimersRef.current) clearTimeout(pending);
      clockTimersRef.current.clear();
    };
  }, []);

  // A phone that was asleep, a tab that was hidden or a reconnect can all
  // leave the clock estimate stale. Refresh it as soon as the page is usable
  // again instead of waiting for the next 15-second tick.
  useEffect(() => {
    function refreshClock() {
      pingClock();
    }
    function onVisibility() {
      if (document.visibilityState === 'visible') refreshClock();
    }
    window.addEventListener('online', refreshClock);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('online', refreshClock);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, []);

  // Phones get a picture-first player: the transport fades out after a couple
  // of seconds of inactivity and any tap on the picture brings it back.
  // Fullscreen is different: the transport stays on screen until the picture
  // is tapped, so it never disappears while the user is reaching for a button.
  // A desktop pointer keeps the inline controls visible, because hover gives
  // no signal that the user is done with them.
  const isTouchUi = typeof window !== 'undefined'
    && (window.matchMedia?.('(pointer: coarse)').matches || window.innerWidth <= 600);

  const wakeControls = useCallback(() => {
    setControlsAwake(true);
    window.clearTimeout(controlsTimerRef.current);
    // Fullscreen keeps the transport on screen until the picture is tapped;
    // only the inline player uses the timed fade.
    if (!isTouchUi || isFullscreen || theater) return;
    controlsTimerRef.current = window.setTimeout(() => {
      if (playbackRef.current?.paused === false) setControlsAwake(false);
    }, 2500);
  }, [isTouchUi, isFullscreen, theater]);

  const toggleControls = useCallback(() => {
    window.clearTimeout(controlsTimerRef.current);
    setControlsAwake((awake) => !awake);
  }, []);

  useEffect(() => {
    window.clearTimeout(controlsTimerRef.current);
    if (playback?.paused !== false || moreOpen || bulkOpen) {
      setControlsAwake(true);
      return undefined;
    }
    wakeControls();
    return () => window.clearTimeout(controlsTimerRef.current);
  }, [playback?.paused, playback?.itemId, moreOpen, bulkOpen, isFullscreen, theater, wakeControls]);

  useEffect(() => () => window.clearTimeout(controlsTimerRef.current), []);

  useEffect(() => {
    if (!moreOpen) return undefined;
    function closeOnOutside(event) {
      if (moreOpen && !moreMenuRef.current?.contains(event.target)) setMoreOpen(false);
    }
    function closeOnEscape(event) {
      if (event.key === 'Escape') setMoreOpen(false);
    }
    document.addEventListener('pointerdown', closeOnOutside);
    document.addEventListener('keydown', closeOnEscape);
    return () => {
      document.removeEventListener('pointerdown', closeOnOutside);
      document.removeEventListener('keydown', closeOnEscape);
    };
  }, [moreOpen]);

  useEffect(() => {
    if (!bulkOpen && !drawerOpen) return undefined;
    function closeOnEscape(event) {
      if (event.key !== 'Escape' || document.querySelector('dialog[open]')) return;
      setDrawerOpen(false);
    }
    document.addEventListener('keydown', closeOnEscape);
    return () => document.removeEventListener('keydown', closeOnEscape);
  }, [bulkOpen, drawerOpen]);

  // Calls play() and, on mobile, degrades to muted autoplay when the browser
  // refuses to start a video with sound without a user gesture. Muted playback
  // still shows the picture; the player then asks for one tap to enable audio.
  async function playVideo({ userGesture = false } = {}) {
    if (!localPlaybackEnabledRef.current) return false;
    const video = videoRef.current;
    if (!video) return false;
    // play() on an ended element restarts it at 0. Only a deliberate click may
    // do that; background sync must leave the last frame on screen.
    if (video.ended && !userGesture) return false;
    if (userGesture) {
      video.muted = false;
      soundEnabledRef.current = true;
      userMutedRef.current = false;
    } else if (soundEnabledRef.current && video.muted) {
      video.muted = false;
    }
    try {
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
        setStatus('浏览器仍然阻止了播放，请再点一次画面');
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
          setStatus('已静音播放，点画面开启声音');
          return true;
        } catch (mutedError) {
          if (mutedError?.name === 'AbortError') return false;
          setAutoplayBlocked(true);
          setSoundPrompt(false);
          setStatus('浏览器阻止了自动播放，请点一下画面开始');
          return false;
        }
      }
      setStatus(`播放失败：${error?.message || '未知错误'}`);
      return false;
    }
  }

  // A tap/click on the video area. If the shared state says "playing", this
  // only fixes local playback; the 1 Hz sync loop catches it up without
  // yanking the other viewers back to this device's clock.
  async function resumeFromGesture() {
    if (Date.now() - suppressClickRef.current < 500) return;
    const video = videoRef.current;
    if (!video) return;
    const wasMuted = video.muted;
    const ok = await playVideo({ userGesture: true });
    if (!ok) return;
    setStatus(wasMuted ? '声音已开启' : isSoloRoom ? '已开始播放' : '已开始播放，正在同步');
    if (playbackRef.current?.paused) {
      broadcastPlayback({ paused: false });
    }
  }

  function sampleMedia() {
    const video = videoRef.current;
    if (!video) return;
    const now = Date.now();
    const previous = mediaProgressRef.current;
    const advancing = !video.paused && !video.seeking && video.currentTime > previous.position + 0.01;
    mediaProgressRef.current = { position: video.currentTime, at: advancing && Math.abs(video.currentTime - previous.position) < 2 ? now : previous.at };
    setMediaSample({ paused: video.paused, seeking: video.seeking,
      advancing: !video.paused && now - mediaProgressRef.current.at < 2500 && document.visibilityState === 'visible',
      drift: playbackRef.current ? roomPositionMs(playbackRef.current, serverNow()) / 1000 - video.currentTime : Infinity });
  }

  function applyPlayback(next, { sampled = false, force = false } = {}) {
    if (replayingRef.current || !localPlaybackEnabledRef.current) return false;
    if (soloRoomRef.current) {
      const video = videoRef.current;
      if (!video || !next || video.dataset.itemId !== next.itemId) return false;
      // Local transport still starts newly mounted media; no room clock or seek.
      if (next.paused) { if (!video.paused) video.pause(); }
      else if (video.paused && !video.ended && !autoplayBlockedRef.current) void playVideo();
      return true;
    }
    const video = videoRef.current;
    if (!video || !next || next.itemId !== currentItemRef.current?.id) return false;
    // A late event from the previous <video> element can still arrive while the
    // new source is loading; never apply the new item's timeline to it.
    if (video.dataset.itemId !== next.itemId) return false;
    if (!next.paused && next.anchorServerMs > serverNow()) {
      video.pause();
      clearTimeout(futureStartRef.current);
      futureStartRef.current = setTimeout(() => {
        if (playbackRef.current === next && !roomClosedRef.current) applyPlayback(next);
      }, Math.min(2000, Math.max(0, next.anchorServerMs - serverNow())));
      return false;
    }
    if (next.paused && !video.paused) video.pause();
    const now = Date.now();
    const fresh = clockIsFresh(clockSampleAtRef.current, now) && socketRef.current?.connected;
    if (!fresh) setClockState('stale');
    const decision = playbackCorrection({ playback: next, now: serverNow(), currentTime: video.currentTime,
      duration: video.duration, ready: video.readyState >= (next.paused ? 1 : 3),
      blocked: seekingRef.current || video.seeking || bufferingRef.current,
      clockFresh: fresh, sampled, force: force || followPendingRef.current,
      ended: video.ended, graceUntil: startGraceUntilRef.current }, correctionRef.current);
    correctionRef.current = decision.state;
    try {
      video.playbackRate = decision.rate;
      if (decision.action === 'seek') video.currentTime = decision.target;
      if (decision.action === 'seek' || Math.abs(decision.delta) <= NOOP_DRIFT_MS / 1000) followPendingRef.current = false;
    } catch { /* Retry against the latest timeline on the next ready event/tick. */ }
    if (next.paused) {
      setAutoplayBlocked(false);
      setSoundPrompt(false);
    } else if (video.paused && !video.ended && !autoplayBlockedRef.current && !seekingRef.current) {
      void playVideo();
    }
    if (debugVisibleRef.current) {
      let buffered = 0;
      try {
        for (let i = 0; i < video.buffered.length; i++) {
          if (video.buffered.start(i) <= video.currentTime && video.buffered.end(i) >= video.currentTime) buffered = video.buffered.end(i) - video.currentTime;
        }
      } catch { /* Source may have changed. */ }
      setDebugStats({ drift: decision.delta, target: decision.target, current: video.currentTime,
        buffered, readyState: video.readyState, rate: video.playbackRate,
        rtt: clockRttRef.current, buffering: bufferingRef.current });
    }
    sampleMedia();
    return decision.action === 'seek' || (fresh && Math.abs(decision.delta) <= NOOP_DRIFT_MS / 1000);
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

  function commitQueue(items) {
    queueRef.current = items;
    setQueue(items);
  }

  function clearSeekTimers() {
    if (seekFallbackTimerRef.current) {
      clearTimeout(seekFallbackTimerRef.current);
      seekFallbackTimerRef.current = null;
    }
    if (seekKeyDebounceRef.current) {
      clearTimeout(seekKeyDebounceRef.current);
      seekKeyDebounceRef.current = null;
    }
    if (seekBroadcastTimerRef.current) {
      clearTimeout(seekBroadcastTimerRef.current);
      seekBroadcastTimerRef.current = null;
    }
  }

  function openSideTab(next) {
    if (next === sideTab) setDrawerOpen(open => !open);
    else {
      setSideTab(next);
      setDrawerOpen(true);
    }
    setMoreOpen(false);
  }

  function preferredVariantIndex(item) {
    if (qualityPref === 'data' && item?.variants?.length) return item.variants.length - 1;
    return 0;
  }

  function showItem(items, index, options = {}) {
    clearTimeout(futureStartRef.current);
    expectedSourceRef.current = "";
    correctionRef.current = {};
    followPendingRef.current = false;
    seekCommittedRef.current = { value: null, at: 0 };
    mediaProgressRef.current = { position: 0, at: 0 };
    ({ items, index } = selectQueueItem(items, index, currentItemRef.current?.id));
    const item = items[index];
    if (!item) return;
    clearSeekTimers();
    seekingRef.current = false;
    pointerActiveRef.current = false;
    commitQueue(items);
    queueCursorRef.current = index;
    setQueueCursor(index);
    currentItemRef.current = item;
    setCurrentItem(item);
    setVariantIndex(preferredVariantIndex(item));
    setPositionMs(0);
    setDuration(0);
    setBuffering(false);
    bufferingRef.current = false;
    setLoading(true);
    setVideoAspect(item.aspect || 16 / 9);
    setAutoplayBlocked(false);
    setSoundPrompt(false);
    setMediaError('');
    // Selecting an item is not watching it: only real playback counts, so a
    // new item always starts with an empty one-second counter.
    watchProgressRef.current = { itemId: item.id, ms: 0, lastAt: 0, lastPosition: 0, done: false };
    const initial = {
      itemId: item.id,
      generation: options.generation || roomSyncRef.current.generation,
      positionMs: 0,
      paused: Boolean(options.paused),
      anchorServerMs: Number(options.anchorServerMs) || serverNow(),
      rate: 1,
      updatedBy: options.updatedBy || clientIdRef.current,
    };
    playbackRef.current = initial;
    // The element is still loading, and the clock may be mid-calibration; keep
    // automatic corrections away for a few seconds so the opening frames do not
    // jump back to 0.
    startGraceUntilRef.current = serverNow() + 4000;
    localAnchorRef.current = { at: Date.now(), anchorServerMs: initial.anchorServerMs };
    setPlayback(initial);
  }

  function seenRequestFields() {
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

  function recommendClock() {
    if (!recommendClockRef.current) recommendClockRef.current = createIntentClock(clientIdRef.current);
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

  function finishRecommendRequest(requestId = '') {
    if (!requestId || recommendPendingRef.current === requestId) {
      recommendPendingRef.current = '';
      clearRecommendTimeout();
    }
    if (recommendAutoRef.current?.requestId === requestId) recommendAutoRef.current = null;
    if (recommendInitialRef.current?.requestId === requestId) recommendInitialRef.current = null;
    if (recommendQuickRef.current?.requestId === requestId) {
      recommendQuickRef.current = null;
      setExploreNextBusy(false);
    }
  }

  // Recommendation results go through the same item sanitizer as feed/search
  // results. The source tag is only a short label; never trust it as markup.
  function sanitizeRecommendationItems(list, limit) {
    const seen = new Set();
    const out = [];
    for (const raw of Array.isArray(list) ? list : []) {
      const item = sanitizeItem(raw);
      if (!item || seen.has(item.id)) continue;
      const kind = ['interest', 'related', 'explore'].includes(raw?.recommendSource?.kind)
        ? raw.recommendSource.kind
        : '';
      if (kind) {
        item.recommendSource = {
          kind,
          topic: String(raw.recommendSource.topic || '')
            .replace(/[\u0000-\u001f\u007f]/g, ' ')
            .slice(0, 40),
        };
      }
      seen.add(item.id);
      out.push(item);
      if (out.length >= limit) break;
    }
    return out;
  }

  function recommendationRequestFields(seed) {
    return {
      ...seenRequestFields(),
      shuffleSeed: seed,
      cooldownBloom: recommendationCooldownBloom(recommendMemoryRef.current),
    };
  }

  function saveRecommendationMemoryState(memory) {
    recommendMemoryRef.current = memory;
    saveRecommendationMemory(user.id, roomId, memory);
  }

  // One request in flight. The extension performs the upstream work; every
  // client receives the same encrypted batch and no client re-shuffles it.
  async function requestRecommendation({ origin = 'manual', mode = 'mixed' } = {}) {
    const automatic = origin === 'auto';
    if (automatic && (!autoRefillSupportedRef.current)) return false;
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
      setStatus(automatic ? '电脑端扩展未连接，暂时不能自动补充' : '电脑端扩展未连接，无法随机推荐');
      return false;
    }

    const seed = Math.floor(Math.random() * 0x7fffffff);
    const sources = planRecommendationSources({
      topics: topicsRef.current,
      currentItem: currentItemRef.current,
      mode,
      seed,
    });
    const requestId = randomId('rc-');
    const batchId = randomId('rb-');
    const version = recommendClock().next();
    const now = Date.now();
    const request = {
      type: MSG.RECOMMEND_REQUEST,
      requestId,
      batchId,
      requester: clientIdRef.current,
      version,
      origin: automatic ? 'auto' : 'manual',
      mode,
      sources,
      limit: automatic ? RECOMMEND_AUTO_LIMIT : RECOMMEND_MANUAL_LIMIT,
      createdAt: now,
      expiresAt: now + RECOMMEND_REQUEST_TTL_MS,
      batchExpiresAt: now + RECOMMEND_BATCH_TTL_MS,
      userId: user.id,
      ...recommendationRequestFields(seed),
    };

    recommendPendingRef.current = requestId;
    clearRecommendTimeout();
    if (automatic) {
      recommendAutoRef.current = { requestId, batchId, requester: clientIdRef.current };
    } else {
      updateRecommendation(state => acceptRecommendationRequest(state, request, { now }));
      setStatus(mode === 'explore' ? '正在换一批不同口味的推荐…' : '正在随机找一批推荐…');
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
      // A single silent timeout means the paired extension predates this
      // protocol. Auto refill is then disabled for this connection, while
      // manual search and the old feed paths keep working.
      autoRefillSupportedRef.current = false;
      if (automatic) {
        setStatus('自动推荐没有响应，本次连接已关闭自动补充；手动搜索仍可使用');
      } else {
        updateRecommendation(state => failRecommendation(
          state,
          requestId,
          '电脑端 70 秒内没有返回推荐。旧版扩展需要更新到 0.6.3 并重新加载；更新前“换一批”不可用。',
        ));
        setStatus('推荐请求超时，请更新电脑端扩展后重试');
      }
    }, RECOMMEND_REQUEST_TTL_MS + 5_000);
    return true;
  }

  // Playback-bar shortcut: ask for one pure-explore batch and place it directly
  // after the current video. The request never enters the shared candidate
  // panel, so an in-flight manual batch stays untouched, and only the client
  // that clicked inserts (everyone applies the resulting QUEUE_ADD in order).
  function requestExploreNext() {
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
    if (queueRef.current.length >= MAX_QUEUE_ITEMS) {
      setStatus('队列已满，先清理一些再加入');
      return;
    }
    if (!canRequestDiscovery()) return;
    if (!agentConnectedRef.current) {
      setStatus('电脑端扩展未连接，暂时不能探索入列');
      return;
    }

    const seed = Math.floor(Math.random() * 0x7fffffff);
    const sources = planRecommendationSources({
      topics: [],
      currentItem: null,
      mode: 'explore',
      seed,
    });
    const requestId = randomId('rc-');
    const batchId = randomId('rb-');
    const version = recommendClock().next();
    const now = Date.now();
    const request = {
      type: MSG.RECOMMEND_REQUEST,
      requestId,
      batchId,
      requester: clientIdRef.current,
      version,
      origin: 'quick',
      mode: 'explore',
      sources,
      limit: RECOMMEND_EXPLORE_NEXT_LIMIT,
      createdAt: now,
      expiresAt: now + RECOMMEND_REQUEST_TTL_MS,
      batchExpiresAt: now + RECOMMEND_BATCH_TTL_MS,
      userId: user.id,
      ...recommendationRequestFields(seed),
    };

    recommendPendingRef.current = requestId;
    recommendQuickRef.current = {
      requestId,
      batchId,
      requester: clientIdRef.current,
      afterItemId: current.id,
    };
    clearRecommendTimeout();
    setExploreNextBusy(true);
    setStatus(`正在找 ${RECOMMEND_EXPLORE_NEXT_LIMIT} 条探索内容，排到下一条…`);

    void sendEvent(request).then((outcome) => {
      if (recommendPendingRef.current !== requestId) return;
      if (outcome.ok) return;
      finishRecommendRequest(requestId);
      setStatus(outcome.message);
    });

    recommendTimeoutRef.current = setTimeout(() => {
      if (recommendPendingRef.current !== requestId) return;
      finishRecommendRequest(requestId);
      setStatus('探索推荐超时，请稍后重试或更新电脑端扩展');
    }, RECOMMEND_REQUEST_TTL_MS + 5_000);
  }

  // A freshly created room has no playback yet, so its first queue is built
  // from up to three saved keywords. The extension fetches a few videos for
  // each keyword; the initiating tab shuffles the combined batch and appends
  // it in one event. Other clients only replay that queue event.
  async function requestInitialQueue() {
    if (!canRequestDiscovery()) return false;
    if (!agentConnectedRef.current) {
      setStatus('电脑端扩展未连接，暂时无法准备初始推荐');
      return false;
    }
    if (recommendPendingRef.current || searchPendingRef.current) {
      setStatus('正在准备初始推荐，请稍候');
      return false;
    }
    const seed = Math.floor(Math.random() * 0x7fffffff);
    const sources = planInitialSources({ topics: topicsRef.current, seed });
    if (!sources.length) return false;

    const requestId = randomId('ri-');
    const batchId = randomId('rb-');
    const version = recommendClock().next();
    const now = Date.now();
    const request = {
      type: MSG.RECOMMEND_REQUEST,
      requestId,
      batchId,
      requester: clientIdRef.current,
      version,
      origin: 'initial',
      mode: 'mixed',
      sources,
      limit: RECOMMEND_INITIAL_LIMIT,
      createdAt: now,
      expiresAt: now + RECOMMEND_REQUEST_TTL_MS,
      batchExpiresAt: now + RECOMMEND_BATCH_TTL_MS,
      userId: user.id,
      ...recommendationRequestFields(seed),
    };

    recommendPendingRef.current = requestId;
    recommendInitialRef.current = {
      requestId,
      batchId,
      seed,
      requester: clientIdRef.current,
    };
    clearRecommendTimeout();
    setStatus(`正在从“${sources.map(source => source.topic).join('、')}”准备初始队列…`);
    setRequestFeedback({ message: '正在通过电脑端准备新房间的初始推荐…', retry: false });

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
      setRequestFeedback(null);
      setStatus('电脑端没有及时返回初始推荐，可用关键词手动搜索，或更新电脑端扩展');
    }, RECOMMEND_REQUEST_TTL_MS + 5_000);
    return true;
  }

  function handleRecommendRequestEvent(event) {
    if (!recommendationRequestIdValid(event.requestId) || !recommendationRequestIdValid(event.batchId)) return;
    recommendClock().observe(event.version);
    if (event.origin !== 'manual') return;
    if (event.requester === clientIdRef.current) return;
    if (Date.now() >= Number(event.expiresAt)) return;
    updateRecommendation(state => acceptRecommendationRequest(state, event, { now: Date.now() }));
  }

  function handleRecommendItemsEvent(event) {
    if (!recommendationRequestIdValid(event.requestId) || !recommendationRequestIdValid(event.batchId)) return;
    recommendClock().observe(event.version);

    const quick = recommendQuickRef.current;
    if (quick && quick.requestId === event.requestId && quick.batchId === event.batchId) {
      finishRecommendRequest(event.requestId);
      if (replayingRef.current || quick.requester !== clientIdRef.current) return;
      const current = currentItemRef.current;
      if (!current) {
        setStatus('当前没有播放中的视频，跳过这次探索入列');
        return;
      }
      const items = sanitizeRecommendationItems(event.items, RECOMMEND_EXPLORE_NEXT_LIMIT)
        .filter(item => queueAdmission(queueRef.current, item.id, MAX_QUEUE_ITEMS) === 'ready');
      const accepted = insertQueue(queueRef.current, items, current.id).accepted;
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
        setStatus(outcome.ok
          ? `已把 ${accepted.length} 条探索内容排到下一条`
          : outcome.message);
      });
      return;
    }

    const initial = recommendInitialRef.current;
    if (initial && initial.requestId === event.requestId && initial.batchId === event.batchId) {
      finishRecommendRequest(event.requestId);
      setRequestFeedback(null);
      if (replayingRef.current || initial.requester !== clientIdRef.current) return;
      if (queueRef.current.length || currentItemRef.current) {
        setStatus('房间已经有队列了，跳过这次初始推荐');
        return;
      }
      const items = sanitizeRecommendationItems(event.items, RECOMMEND_INITIAL_LIMIT)
        .filter(item => queueAdmission(queueRef.current, item.id, MAX_QUEUE_ITEMS) === 'ready');
      if (!items.length) {
        setStatus('初始推荐没有找到可播放的视频，可用关键词手动搜索');
        return;
      }
      const shuffled = recommendationShuffle(
        items,
        recommendationRandom(recommendationSeed(initial.seed, 'initial-queue')),
      );
      void sendEvent({
        type: MSG.QUEUE_ADD,
        items: shuffled,
        selectItemId: shuffled[0].id,
      }).then((outcome) => {
        setStatus(outcome.ok
          ? `已把 ${shuffled.length} 条初始推荐加入队列`
          : outcome.message);
      });
      return;
    }

    const auto = recommendAutoRef.current;
    if (auto && auto.requestId === event.requestId && auto.batchId === event.batchId) {
      finishRecommendRequest(event.requestId);
      if (replayingRef.current || auto.requester !== clientIdRef.current) return;
      if (!autoRefillSupportedRef.current) return;
      const remaining = queueRef.current.length - queueCursorRef.current - 1;
      if (remaining > 2 || queueRef.current.length >= MAX_QUEUE_ITEMS) {
        setStatus('队列已经变化，跳过这次自动补充');
        return;
      }
      const items = sanitizeRecommendationItems(event.items, RECOMMEND_AUTO_LIMIT)
        .filter(item => queueAdmission(queueRef.current, item.id, MAX_QUEUE_ITEMS) === 'ready');
      if (!items.length) {
        setStatus('自动推荐没有找到新的可播放内容');
        return;
      }
      void sendEvent({ type: MSG.QUEUE_ADD, items }).then(outcome => {
        if (outcome.ok) setStatus(`已自动补充 ${items.length} 条推荐到队尾`);
        else setStatus(outcome.message);
      });
      return;
    }

    if (event.origin !== 'manual') return;
    if (recommendPendingRef.current === event.requestId) finishRecommendRequest(event.requestId);
    const items = sanitizeRecommendationItems(event.items, RECOMMEND_MANUAL_LIMIT);
    const next = acceptRecommendationResult(recommendationRef.current, event, items, { now: Date.now() });
    if (next === recommendationRef.current) return;
    commitRecommendation(next);
    if (next.status === 'empty') {
      setStatus(event.failures?.length
        ? `这批推荐没有新内容：${event.failures[0].message}`
        : '这批推荐没有新的可播放内容，换一批试试');
    } else {
      setStatus(`已收到 ${next.items.length} 条随机候选，不会自动播放`);
    }
  }

  // Shared by the local click and by remote envelopes. The click goes through
  // this first (with the same opId the echo carries), so the room reacts at
  // once and a slow or failed round trip cannot leave the local versions ahead
  // of its own queue.
  function applyRecommendAction(event, { serverTime, senderId, quiet = false }) {
    const batchId = String(event.batchId || '');

    if (event.action === 'accept-all') {
      const candidates = sanitizeRecommendationItems(event.items, RECOMMEND_MANUAL_LIMIT)
        .filter(item => queueAdmission(queueRef.current, item.id, MAX_QUEUE_ITEMS) === 'ready');
      if (!candidates.length) {
        if (!quiet) setStatus('这些候选都已在队列里，或队列已满');
        return;
      }
      const result = insertQueue(queueRef.current, candidates, '');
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
    const admission = queueAdmission(queueRef.current, item.id, MAX_QUEUE_ITEMS);
    if (admission !== 'ready') {
      removeCandidate();
      if (!quiet) setStatus(admission === 'duplicate' ? '这条已经在队列里了' : '队列已满，先清理一些再加入');
      return;
    }
    const placement = event.placement === 'tail' ? 'tail' : 'next';
    const afterItemId = /^\d{5,25}$/.test(String(event.afterItemId || ''))
      ? String(event.afterItemId)
      : (currentItemRef.current?.id || '');
    const result = placement === 'tail'
      ? insertQueue(queueRef.current, [item], '')
      : insertQueue(queueRef.current, [item], afterItemId);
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
      quiet: replayingRef.current,
    });
  }

  function handleRecommendSettingsEvent(event) {
    recommendClock().observe(event.version);
    updateRecommendation(state => acceptRecommendationSettings(state, event));
  }

  function recommendCandidateAction(item, action, placement = 'next') {
    if (!item) return;
    const batchId = recommendationRef.current.batchId;
    if (!batchId) return;
    if (action === 'accept') {
      const admission = queueAdmission(queueRef.current, item.id, MAX_QUEUE_ITEMS);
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
      senderId: clientIdRef.current,
    });
    void sendEvent(event);
  }

  // One click adds every remaining candidate. Sending a single event keeps the
  // shared batch and every viewer's queue identical without six round trips.
  function acceptAllCandidates() {
    const batchId = recommendationRef.current.batchId;
    if (!batchId) return;
    const candidates = sanitizeRecommendationItems(
      recommendationRef.current.items,
      RECOMMEND_MANUAL_LIMIT,
    ).filter(item => queueAdmission(queueRef.current, item.id, MAX_QUEUE_ITEMS) === 'ready');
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
      senderId: clientIdRef.current,
    });
    void sendEvent(event);
  }

  function toggleAutoRefill(checked) {
    const event = {
      type: MSG.RECOMMEND_SETTINGS,
      autoRefill: Boolean(checked),
      version: recommendClock().next(),
    };
    updateRecommendation(state => acceptRecommendationSettings(state, event));
    void sendEvent(event).then(outcome => {
      if (!outcome.ok) setStatus(`自动补充设置未同步：${outcome.message}`);
    });
  }

  function broadcastSeenState() {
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

  function saveSeenHistory() {
    persistUserSeen(user.id, userSeenRef.current);
    setSeenRevision((revision) => revision + 1);
    scheduleSeenBroadcast(1200);
  }

  // A video is "seen" only after one second of real playback. timeupdate fires
  // while the element is playing, so a paused room, a seek or a stall does not
  // count; an item that was queued but never watched stays eligible to be
  // recommended again once it leaves the queue.
  function notePlaybackProgress(video) {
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
    if (rememberItems(userSeenRef.current, [item])) {
      saveSeenHistory();
    }
  }

  function canRequestDiscovery() {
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

  useEffect(() => () => {
    clearTimeout(searchTimeoutRef.current);
    searchRequestIdRef.current = '';
  }, []);

  function clearSearchPending() {
    if (searchTimeoutRef.current) {
      clearTimeout(searchTimeoutRef.current);
      searchTimeoutRef.current = null;
    }
    searchPendingRef.current = false;
    searchRequestIdRef.current = '';
    setSearchBusy(false);
  }

  useEffect(() => {
    if (!joined || roomClosed || !agentConnected || playback?.paused !== false
      || !autoRefillSupportedRef.current
      || recommendPendingRef.current || searchPendingRef.current
      || !socketRef.current?.connected) return;
    if (autoFeedSuppressedItemRef.current === currentItemRef.current?.id) return;
    const key = autoFeedKey(queue, queueCursor, participants, clientIdRef.current);
    const attempts = recommendAttemptsRef.current;
    if (!key || attempts.has(key)) return;
    attempts.add(key);
    if (attempts.size > 100) attempts.delete(attempts.values().next().value);
    void requestRecommendation({ origin: 'auto', mode: 'mixed' });
  }, [
    joined, roomClosed, agentConnected, playback?.paused, queue, queueCursor,
    participants, searchBusy, recommendation.autoRefill,
  ]);

  async function requestSearch({
    query,
    autoPlay = false,
    insertAfterId = '',
  } = {}) {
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
    const anchorId = /^\d{5,25}$/.test(String(insertAfterId || ''))
      ? String(insertAfterId)
      : current?.id || '';
    const requestId = randomId('q-');
    searchRequestIdRef.current = requestId;
    lastDiscoveryRef.current = { kind: 'search', options: { query: text, autoPlay: false, insertAfterId: anchorId } };
    setRequestFeedback({ message: `等待电脑端搜索“${text}”…`, retry: false });
    const outcome = await sendEvent({
      type: MSG.SEARCH_REQUEST,
      requestId,
      query: text,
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
    setStatus(`正在通过电脑端在 x.com 搜索“${text}”`);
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
    }, 45_000);
  }

  useEffect(() => {
    if (!joined || !agentConnected || libraryState !== 'ready'
      || roomInfo?.ownerUserId !== user.id || !topics.length
      || initialQueueRoomRef.current === roomId) return;
    if (queueRef.current.length || currentItemRef.current) return;
    initialQueueRoomRef.current = roomId;
    void requestInitialQueue();
  }, [joined, agentConnected, libraryState, roomInfo?.ownerUserId, user.id, roomId, topics]);

  function randomSearch() {
    const topic = EXPLORE_TOPICS[Math.floor(Math.random() * EXPLORE_TOPICS.length)];
    setSearchQuery(topic);
    requestSearch({ query: topic, autoPlay: !currentItemRef.current });
  }

  function searchTopic(topic) {
    const text = normalizeTopic(topic);
    if (!text) return;
    setSearchQuery(text);
    const current = currentItemRef.current;
    requestSearch({
      query: text,
      autoPlay: !current,
      insertAfterId: current?.id || '',
    });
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
    setStatus(saved
      ? '已从收藏移除'
      : '已从收藏移除，但浏览器本地存储不可写，刷新后可能恢复');
  }

  async function playFavorite(item) {
    if (!item) return;
    if (queueAdmission(queueRef.current, item.id, MAX_QUEUE_ITEMS) === 'full') {
      setStatus('队列已满，先清理一些再载入收藏');
      return;
    }
    const result = await sendEvent({ type: MSG.QUEUE_ADD, items: [item], selectItemId: item.id });
    if (result.ok) setStatus(`已发送载入请求：@${item.handle || item.id}`);
  }

  async function queueFavorite(item) {
    if (!item) return;
    const admission = queueAdmission(queueRef.current, item.id, MAX_QUEUE_ITEMS);
    if (admission !== 'ready') {
      setStatus(admission === 'duplicate' ? '这个收藏已在队列中' : '队列已满，请先清理不需要的条目');
      return;
    }
    const result = await sendEvent({ type: MSG.QUEUE_ADD, items: [item] });
    if (result.ok) setStatus(`已发送入队请求：@${item.handle || item.id}`);
  }

  function askQueueConfirmation(kind, itemId = '') {
    const items = queueRef.current;
    const currentId = currentItemRef.current?.id || '';
    const pending = Math.max(0, items.length - queueCursorRef.current - 1);
    const shared = isSoloRoom ? '' : '此操作会同步影响房间内所有观看者。';
    const details = kind === 'replace'
      ? { title: '用收藏替换队列？', message: `将用 ${favoriteQueueBatch(favorites, MAX_QUEUE_ITEMS).length} 条收藏替换当前 ${items.length} 条队列，载入第一条并暂停。${shared}` }
      : kind === 'clear-pending'
        ? { title: '清空待播视频？', message: `将删除当前视频后面的 ${pending} 条视频，当前播放不变。${shared}` }
        : { title: '删除当前视频？', message: `将移除正在观看的视频，并切换到剩余队列中的视频；队列为空时停止。${shared}` };
    setDialogError('');
    setConfirmation({ kind, itemId, currentId, ids: items.map(item => item.id), ...details });
  }

  async function useFavoritesAsQueue(confirmed = false, validate = () => true) {
    if (!favorites.length) { setStatus('还没有收藏的视频'); return; }
    if (!confirmed && queueRef.current.length) { askQueueConfirmation('replace'); return; }
    const items = favoriteQueueBatch(favorites, MAX_QUEUE_ITEMS);
    if (!items.length) { setStatus('收藏体积太大，无法放进一条加密消息'); return; }
    const result = await sendEvent({ type: MSG.QUEUE_SET, items, selectItemId: items[0].id }, validate);
    if (result.ok) setStatus(`已发送替换请求：${items.length} 条收藏${items.length < favorites.length ? '（受消息大小限制，仅使用部分收藏）' : ''}`);
    return result;
  }

  async function confirmQueueAction() {
    if (!confirmation || actionBusyRef.current) return;
    if (!confirmationStillValid(confirmation, queueRef.current, currentItemRef.current?.id || '')) {
      setConfirmation(null);
      setStatus('队列已被更新，请检查后重新操作');
      return;
    }
    actionBusyRef.current = true;
    setConfirmBusy(true);
    try {
      const validate = () => confirmationStillValid(confirmation, queueRef.current, currentItemRef.current?.id || '');
      const result = confirmation.kind === 'replace'
        ? await useFavoritesAsQueue(true, validate)
        : await sendEvent({ type: MSG.QUEUE_EDIT, action: confirmation.kind === 'remove' ? 'remove' : 'clear-pending', itemId: confirmation.itemId }, validate);
      if (result?.ok) setConfirmation(null);
      else setDialogError(result?.message || '操作未发送，请重试');
    } finally {
      actionBusyRef.current = false;
      setConfirmBusy(false);
    }
  }

  // ---------------------------------------------------------------------------
  // Account library sync
  //
  // Favorites and keyword buttons are cached in this browser and, once a
  // library key exists, sealed and stored per account. Pulls merge remote
  // entries into the local cache; pushes happen shortly after a local edit.
  // The key itself never reaches the server.
  // ---------------------------------------------------------------------------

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
      const updatedAt = await pushLibrary(SERVER_URL, account.token, kind, payload);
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
      const remote = await fetchLibrary(SERVER_URL, account.token);
      if (run !== libraryRunRef.current) return;
      const remoteValues = {};
      for (const kind of ['favorites', 'topics', 'seen']) {
        const record = remote?.[kind];
        if (!record?.payload) continue;
        try {
          const opened = await openLibrary(user.id, kind, record.payload);
          remoteValues[kind] = kind === 'favorites'
            ? cleanFavorites(opened)
            : kind === 'topics' ? cleanTopics(opened) : [...cleanSeenKeys(opened)];
          if (Number(record.updatedAt)) rememberLibrarySync(kind, Number(record.updatedAt));
        } catch {
          // A record from an older, differently-keyed build cannot be read.
          // Keep the local copy and let the upload below replace it.
        }
      }
      if (run !== libraryRunRef.current) return;
      // If this device had no local edits since the last pull, the cloud copy
      // wins (another device may have added something newer). Otherwise keep
      // local additions in front and append the remote ones.
      const localFavorites = favoritesRef.current;
      const localTopics = topicsRef.current;
      const mergedFavorites = remoteValues.favorites
        && JSON.stringify(cleanFavorites(localFavorites)) === librarySyncedRef.current.favorites
        ? remoteValues.favorites
        : mergeFavorites(localFavorites, remoteValues.favorites || []);
      const mergedTopics = remoteValues.topics
        && JSON.stringify(cleanTopics(localTopics)) === librarySyncedRef.current.topics
        ? remoteValues.topics
        : mergeTopics(localTopics, remoteValues.topics || []);
      const localSeen = [...userSeenRef.current];
      const mergedSeen = remoteValues.seen
        && JSON.stringify(cleanSeenKeys(localSeen)) === librarySyncedRef.current.seen
        ? cleanSeenKeys(remoteValues.seen)
        : mergeSeenKeys(localSeen, remoteValues.seen || []);
      userSeenRef.current = mergedSeen;
      persistUserSeen(user.id, mergedSeen);
      favoritesRef.current = mergedFavorites;
      topicsRef.current = mergedTopics;
      persistFavorites(user.id, mergedFavorites);
      persistTopics(user.id, mergedTopics);
      setFavorites(mergedFavorites);
      setTopics(mergedTopics);
      librarySyncedRef.current = {
        favorites: remoteValues.favorites ? JSON.stringify(remoteValues.favorites) : '',
        topics: remoteValues.topics ? JSON.stringify(remoteValues.topics) : '',
        seen: remoteValues.seen ? JSON.stringify(remoteValues.seen) : '',
      };
      setSeenRevision((revision) => revision + 1);
      setLibraryState('ready');
      // Create the remote record on first use, or upload entries this device
      // had before the account library existed. Only clear an earlier failure
      // once both kinds have gone through, so one successful upload cannot
      // hide the other kind's error.
      void Promise.all([
        pushLibraryKind('favorites', mergedFavorites),
        pushLibraryKind('topics', mergedTopics),
        pushLibraryKind('seen', [...mergedSeen]),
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
    // The library belongs to the signed-in account, so this runs once per Room.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user.id]);

  // Debounce uploads so editing several favorites in a row costs one request.
  useEffect(() => {
    if (libraryState !== 'ready') return undefined;
    const timer = setTimeout(() => {
      void Promise.all([
        pushLibraryKind('favorites', favoritesRef.current),
        pushLibraryKind('topics', topicsRef.current),
        pushLibraryKind('seen', [...userSeenRef.current]),
      ]).then((results) => {
        if (results.every(Boolean)) setLibraryError('');
      });
    }, 900);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [favorites, topics, libraryState, seenRevision]);

  function manageQueue(action, itemId = '') {
    if (action === 'clear-pending' || (action === 'remove' && itemId === currentItemRef.current?.id)) {
      askQueueConfirmation(action, itemId);
      return;
    }
    sendEvent({ type: MSG.QUEUE_EDIT, action, itemId });
  }

  function queueNext(auto = false) {
    const items = queueRef.current;
    const index = queueCursorRef.current;
    const current = items[index];
    if (!current) return;
    const target = items[index + 1];
    if (!target) {
      if (!auto) setStatus('已经是队列最后一条');
      return;
    }
    const eligible = auto && socketRef.current?.signalSupported ? eligiblePeers(participantsRef.current, peerStatusRef.current, serverNow()) : null;
    const self = `${clientIdRef.current}/${sessionIdRef.current}`;
    if (auto && eligible?.length > 1 && eligible[0] !== self) return;
    const coordinate = auto && eligible?.length > 1 && playbackRef.current?.paused === false;
    const paused = coordinate ? true : Boolean(playbackRef.current?.paused ?? true);
    const intent = stampIntent({ type: MSG.QUEUE_NEXT, fromItemId: current.id, toItemId: target.id, paused });
    if (coordinate) {
      intent.advance = { advanceId: generationOf(intent.version), generation: intent.generation,
        eligible, coordinator: self, deadline: serverNow() + READY_MS };
      waitRef.current = intent.advance;
    }
    // Start locally before the encrypted round trip so the next video uses the
    // prefetched buffer immediately. The echoed QUEUE_NEXT is ignored here
    // (fromItemId no longer matches) but still advances every other viewer.
    showItem(items, index + 1, {
      paused,
      anchorServerMs: serverNow(),
      updatedBy: clientIdRef.current,
    });
    sendEvent(intent);
  }

  function queuePrev() {
    const items = queueRef.current;
    const index = queueCursorRef.current;
    const current = items[index];
    if (!current || index <= 0) return;
    const target = items[index - 1];
    if (!target) return;
    sendEvent({
      type: MSG.QUEUE_PREV,
      fromItemId: current.id,
      toItemId: target.id,
      paused: Boolean(playbackRef.current?.paused ?? true),
    });
  }

  function queueJump(index) {
    const items = queueRef.current;
    const target = items[index];
    if (!target) return;
    const fromItemId = currentItemRef.current?.id || '';
    // Clicking the item that is already playing is a no-op; otherwise the
    // selection would rebuild its playback record at 0s.
    if (target.id === fromItemId) return;
    // Move first, then select. The rest of the queue keeps its relative order,
    // and showItem drops the previous current item just like next/prev do.
    const moved = moveToFront(items, target.id);
    const movedIndex = moved.findIndex(entry => entry.id === target.id);
    const intent = stampIntent({ type: MSG.QUEUE_JUMP, fromItemId, toItemId: target.id, index, moveToFront: true, paused: Boolean(playbackRef.current?.paused ?? true) });
    // Switch locally before the encrypted round trip so the click feels direct.
    // The echoed QUEUE_JUMP is ignored by this client (fromItemId no longer
    // matches) but still moves every other viewer.
    showItem(moved, movedIndex, {
      paused: Boolean(playbackRef.current?.paused ?? true),
      anchorServerMs: serverNow(),
      updatedBy: clientIdRef.current,
    });
    sendEvent(intent);
  }

  async function handleEnvelope(envelope) {
    if (!envelope || !cipherRef.current) return;
    const dedupeKey = `${envelope.senderId}:${envelope.clientSeq}`;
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
    if (eventFields(event, currentItemRef.current?.id || '').length) {
      intentClockRef.current.observe(event.version);
    }
    if (!acceptIntent(roomSyncRef.current, event, { local: envelope.senderId === clientIdRef.current, currentItemId: currentItemRef.current?.id || '' })) return;
    if (event.type === MSG.PLAYBACK && event.advanceId) {
      completedAdvancesRef.current.add(event.advanceId);
      if (completedAdvancesRef.current.size > 100) completedAdvancesRef.current.delete(completedAdvancesRef.current.values().next().value);
    }
    if (eventFields(event, currentItemRef.current?.id || '').some(field => field !== 'queue') && envelope.senderId !== clientIdRef.current) waitRef.current = event.advance || null;
    if (event.type === MSG.SEEN_STATE) {
      const senderUserId = String(event.userId || '');
      if (!senderUserId || !/^[A-Za-z0-9_-]{1,80}$/.test(senderUserId)) return;
      if (envelope.senderId === clientIdRef.current) return;
      const bloom = BloomFilter.fromBase64(String(event.bloom || ''));
      if (bloom) peerSeenRef.current.set(envelope.senderId, bloom);
      return;
    }

    // Queueing an item is not watching it; notePlaybackProgress() records the
    // seen keys once the item has actually played for a second.

    if (event.type === MSG.CHAT) {
      const text = String(event.text || '').replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 500);
      if (!text) return;
      setChat((previous) => [
        ...previous.slice(-199),
        { key: dedupeKey, senderId: envelope.senderId, text, at: envelope.serverTime },
      ]);
      return;
    }

    if (event.type === MSG.ITEM) {
      const item = sanitizeItem(event.item);
      if (!item) {
        setStatus('电脑端返回了无效的视频源');
        return;
      }
      const mode = event.mode === 'append' ? 'append' : 'play';
      const items = mergeQueue(queueRef.current, [item]);
      const index = items.findIndex((entry) => entry.id === item.id);
      const shouldSelect = mode === 'play' || queueCursorRef.current < 0;
      if (shouldSelect) {
        showItem(items, index, {
          paused: true,
          anchorServerMs: envelope.serverTime,
          updatedBy: envelope.senderId,
        });
        setStatus(`已载入 @${item.handle || 'unknown'} 的视频`);
      } else {
        commitQueue(items);
        setStatus(`已加入队列：@${item.handle || 'unknown'}（共 ${items.length} 条）`);
      }
      return;
    }

    if (event.type === MSG.QUEUE_ADD) {
      const incoming = sanitizeItems(event.items);
      if (!incoming.length) return;
      const afterItemId = typeof event.afterItemId === 'string' ? event.afterItemId : '';
      const items = afterItemId
        ? insertQueue(queueRef.current, incoming, afterItemId).items
        : mergeQueue(queueRef.current, incoming);
      let index = queueCursorRef.current;
      if (index < 0) index = 0;
      if (typeof event.selectItemId === 'string') {
        const found = items.findIndex((entry) => entry.id === event.selectItemId);
        if (found >= 0) index = found;
      }
      if (index !== queueCursorRef.current) {
        showItem(items, index, {
          paused: true,
          anchorServerMs: envelope.serverTime,
          updatedBy: envelope.senderId,
        });
      } else {
        commitQueue(items);
      }
      return;
    }

    // Favorites can replace the whole queue in one encrypted event. Every
    // client applies the same list and starts on the same entry, paused, so a
    // shared room stays in step.
    if (event.type === MSG.QUEUE_SET) {
      const incoming = sanitizeItems(event.items, MAX_QUEUE_ITEMS);
      if (!incoming.length) return;
      const selectItemId = typeof event.selectItemId === 'string' ? event.selectItemId : '';
      let index = incoming.findIndex((item) => item.id === selectItemId);
      if (index < 0) index = 0;
      autoFeedSuppressedItemRef.current = '';
      showItem(incoming, index, {
        paused: true,
        anchorServerMs: envelope.serverTime,
        updatedBy: envelope.senderId,
      });
      setStatus(`收藏已载入队列：${incoming.length} 条`);
      return;
    }

    if (event.type === MSG.SEARCH_REQUEST) {
      if (event.requestId) discoveryRequestsRef.current.add(event.requestId);
      return;
    }

    if (event.type === MSG.QUEUE_EDIT) {
      const currentId = currentItemRef.current?.id || '';
      const result = editQueue(queueRef.current, currentId, event);
      if (event.action === 'clear-pending') {
        for (const id of discoveryRequestsRef.current) ignoredDiscoveryRef.current.add(id);
        discoveryRequestsRef.current.clear();
        clearSearchPending();
        setRequestFeedback(null);
      }
      autoFeedSuppressedItemRef.current = currentId;
      if (!result.items.length) {
        videoRef.current?.pause();
        commitQueue([]);
        queueCursorRef.current = -1;
        setQueueCursor(-1);
        currentItemRef.current = null;
        setCurrentItem(null);
        playbackRef.current = null;
        setPlayback(null);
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
        queueCursorRef.current = result.index;
        setQueueCursor(result.index);
      }
      setStatus(isSoloRoom ? '队列已更新' : '队列已更新，已同步到所有设备');
      return;
    }

    if (event.type === MSG.QUEUE_NEXT) {
      const items = queueRef.current;
      const index = queueCursorRef.current;
      const current = items[index];
      if (!current || (event.fromItemId && event.fromItemId !== current.id)) return;
      const target = items[index + 1];
      if (!target || (event.toItemId && event.toItemId !== target.id)) return;
      showItem(items, index + 1, {
        paused: Boolean(event.paused),
        anchorServerMs: envelope.serverTime,
        updatedBy: envelope.senderId,
      });
      return;
    }

    if (event.type === MSG.QUEUE_PREV) {
      const items = queueRef.current;
      const index = queueCursorRef.current;
      const current = items[index];
      if (!current || index <= 0 || (event.fromItemId && event.fromItemId !== current.id)) return;
      const target = items[index - 1];
      if (!target || (event.toItemId && event.toItemId !== target.id)) return;
      showItem(items, index - 1, {
        paused: Boolean(event.paused),
        anchorServerMs: envelope.serverTime,
        updatedBy: envelope.senderId,
      });
      return;
    }

    if (event.type === MSG.QUEUE_JUMP) {
      const items = queueRef.current;
      const index = Number(event.index);
      const move = event.moveToFront === true && typeof event.toItemId === 'string';
      if (!move && (!Number.isInteger(index) || index < 0 || index >= items.length)) return;
      if (move && event.toItemId === event.fromItemId) return;
      const targetIndex = move
        ? items.findIndex(entry => entry.id === event.toItemId)
        : index;
      if (targetIndex < 0) return;
      if (event.toItemId && items[targetIndex].id !== event.toItemId) return;
      if (event.fromItemId && items[queueCursorRef.current]?.id !== event.fromItemId) return;
      // New senders ask every client to move the picked item to the front
      // before selecting it. Older senders keep the plain index jump.
      const next = move ? moveToFront(items, event.toItemId) : items;
      const nextIndex = move
        ? next.findIndex(entry => entry.id === event.toItemId)
        : targetIndex;
      showItem(next, nextIndex, {
        paused: Boolean(event.paused),
        anchorServerMs: envelope.serverTime,
        updatedBy: envelope.senderId,
      });
      return;
    }

    if (event.type === MSG.RECOMMEND_REQUEST) {
      handleRecommendRequestEvent(event);
      return;
    }

    if (event.type === MSG.RECOMMEND_ITEMS) {
      handleRecommendItemsEvent(event);
      return;
    }

    if (event.type === MSG.RECOMMEND_ACTION) {
      handleRecommendActionEvent(event, envelope);
      return;
    }

    if (event.type === MSG.RECOMMEND_SETTINGS) {
      handleRecommendSettingsEvent(event);
      return;
    }

    if (event.type === MSG.SEARCH_ITEMS) {
      discoveryRequestsRef.current.delete(event.requestId);
      if (ignoredDiscoveryRef.current.has(event.requestId)) return;
      const isOwnRequest = !event.requestId
        || event.requestId === searchRequestIdRef.current;
      if (isOwnRequest) { clearSearchPending(); setRequestFeedback(null); }
      const incoming = sanitizeItems(event.items);
      const query = String(event.query || '').slice(0, MAX_SEARCH_QUERY);
      if (!incoming.length) {
        if (!isOwnRequest) return;
        const rawCount = Number(event.rawCount);
        setRequestFeedback({ message: `“${query}”这批没有新视频，可换关键词或重试`, retry: true });
        setStatus(rawCount === 0
          ? `没有搜到“${query}”的视频。换个关键词，或确认 x.com 已登录`
          : `“${query}”这批没有新视频，已过滤本房间出现过的内容；可换个关键词再试`);
        return;
      }
      const currentId = currentItemRef.current?.id || '';
      const result = insertNext(queueRef.current, incoming, currentId);
      autoFeedSuppressedItemRef.current = '';
      if (!currentId && result.firstIndex >= 0) {
        showItem(result.items, result.firstIndex, {
          paused: false, anchorServerMs: envelope.serverTime, updatedBy: envelope.senderId,
        });
      } else {
        commitQueue(result.items);
        queueCursorRef.current = result.items.findIndex(item => item.id === currentId);
        setQueueCursor(queueCursorRef.current);
      }
      setStatus(result.placed > 0
        ? (currentId ? `已把 ${result.placed} 条“${query}”视频排到下一条，当前播放不变` : `已载入 ${result.placed} 条“${query}”视频`)
        : '搜索结果没有可加入的条目，队列可能已满');
      return;
    }

    if (event.type === MSG.PLAYBACK) {
      if (!currentItemRef.current || event.itemId !== currentItemRef.current.id) return;
      // Our own echo is not authoritative: while a finger is on the seek bar,
      // an older broadcast can arrive after a newer local value and yank the
      // slider backwards. Local state already reflects what we sent.
      if (envelope.senderId === clientIdRef.current) return;
      // While a finger is on the seek bar, the drag owns the position — never
      // let a mid-drag broadcast yank the slider. But a remote play/pause made
      // during the drag must not be discarded either: stash its state into the
      // playback ref so the seek we broadcast on release inherits it instead of
      // resurrecting the pre-drag paused flag and undoing the other viewer's
      // action room-wide.
      if (seekingRef.current) {
        if (!playbackRef.current) return;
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
        setPlayback(playbackRef.current);
        return;
      }
      // Likewise, ignore remote playback anchored clearly before our own latest
      // action (seek, pause, item change). This closes the race where the other
      // device sends a pre-action position while ours is still in flight.
      const anchorServerMs = Number(event.anchorServerMs) || envelope.serverTime;
      const local = localAnchorRef.current;
      if (Date.now() - local.at < 3000 && anchorServerMs < local.anchorServerMs - 1000) {
        return;
      }
      const next = {
        itemId: event.itemId,
        generation: event.generation || roomSyncRef.current.generation,
        positionMs: Math.max(0, Number(event.positionMs) || 0),
        paused: Boolean(event.paused),
        anchorServerMs,
        rate: Math.min(2, Math.max(0.5, Number(event.rate) || 1)),
        updatedBy: event.updatedBy || envelope.senderId,
      };
      // A pause broadcast delayed on the wire describes where playback was, not
      // where it now is. Keep the pause but stay at the local frame instead of
      // rewinding.
      const video = videoRef.current;
      const envelopeAge = serverNow() - (Number(envelope.serverTime) || serverNow());
      if (next.paused && video && Number.isFinite(video.currentTime)
        && envelopeAge > 2000 && video.currentTime > 0
        && roomPositionMs(next, serverNow()) / 1000 < video.currentTime - 1.2) {
        next.positionMs = Math.round(video.currentTime * 1000);
        next.anchorServerMs = serverNow();
      }
      playbackRef.current = next;
      setPlayback(next);
      if (!replayingRef.current) applyPlayback(next, { force: event.seek === true });
      return;
    }

    if (event.type === MSG.AGENT_ERROR) {
      const requestId = String(event.requestId || '');
      const isSearch = requestId && requestId === searchRequestIdRef.current;
      if (!requestId || isSearch) {
        setRequestFeedback({ message: `电脑端解析失败：${String(event.message || 'unknown').slice(0, 300)}`, retry: true });
        clearSearchPending();
      }
      setStatus(`电脑端解析失败：${String(event.message || 'unknown').slice(0, 300)}`);
    }
  }

  function retryRoomConnection() {
    if (roomClosedRef.current) return;
    const socket = socketRef.current;
    if (socket?.active) {
      setRoomState('reconnecting');
      setJoinConnecting(true);
      socket.connect?.();
      pingClock();
      return;
    }
    socketRef.current?.disconnect();
    socketRef.current = null;
    autoJoinKeyRef.current = '';
    joinRoom();
  }

  function joinRoom() {
    if (!cipherRef.current) {
      setStatus('房间密钥尚未准备好');
      return;
    }
    if (socketRef.current?.active) return;

    socketRef.current?.disconnect();
    const socket = roomConnection(SERVER_URL, {
      transports: ['websocket'],
      reconnection: true,
    });
    socketRef.current = socket;
    clockSampleAtRef.current = 0;
    clockSamplesRef.current = [];
    clockPingRef.current += 1;
    setJoinConnecting(true);
    setRoomState('connecting');
    setClockState('stale');
    setStatus('正在连接服务器');

    socket.on('connect', () => {
      if (socketRef.current !== socket || roomClosedRef.current) return;
      setRoomState(joinedRef.current ? 'restoring' : 'joining');
      setStatus(joinedRef.current ? '正在恢复房间状态' : '正在加入房间');
      socket.emit(
        'room:join',
        {
          roomId,
          clientId: clientIdRef.current,
          sessionId: sessionIdRef.current,
          name,
          sessionToken: account.token,
        },
        (response) => {
          if (socketRef.current !== socket || roomClosedRef.current) return;
          if (!response?.ok) {
            const messages = {
              auth_required: '登录已失效，请重新登录',
              room_private: '这是单人房间，只有创建者可以进入',
              room_full: '房间已满',
            };
            setRoomState('error');
            setStatus(`加入失败：${messages[response?.error] || response?.error || 'unknown'}`);
            setJoinConnecting(false);
            socket.disconnect();
          }
        },
      );
      pingClock();
    });

    const ingress = serialIngress();
    socket.on('room:signal', envelope => {
      void signalIngressRef.current(() => socketRef.current === socket && !roomClosedRef.current ? handleSignal(envelope) : undefined);
    });
    socket.on('room:snapshot', (snapshot) => {
      void ingress(async () => {
      if (socketRef.current !== socket || roomClosedRef.current) return;
      socket.signalSupported = snapshot.signalSupported === true;
      for (const signal of snapshot.signals || []) void signalIngressRef.current(() => handleSignal(signal));
      const restoring = joinedRef.current;
      setRoomState(restoring ? 'restoring' : 'joining');
      setJoinConnecting(true);
      setParticipants(snapshot.participants || []);
      agentConnectedRef.current = Boolean(snapshot.agentConnected);
      setAgentConnected(Boolean(snapshot.agentConnected));
      setEnvelopes(snapshot.envelopes || []);
      replayingRef.current = true;
      const sorted = [...(snapshot.envelopes || [])].sort((a, b) => a.seq - b.seq);
      try {
      for (const envelope of sorted) {
        if (socketRef.current !== socket || roomClosedRef.current) return;
        await handleEnvelope(envelope);
      }
      } finally { replayingRef.current = false; }
      if (socketRef.current !== socket || roomClosedRef.current) return;
      await requestRecovery();
      if (socketRef.current !== socket || roomClosedRef.current) return;
      joinedRef.current = true;
      setJoined(true);
      setJoinConnecting(false);
      setRoomState('connected');
      clockSampleAtRef.current = 0;
      setClockState('stale');
      setStatus(
        snapshot.agentConnected || roleRef.current === 'host'
          ? '已加入房间'
          : '已加入房间，等待电脑端上线',
      );
      pingClock();
      applyPlayback(playbackRef.current);
      scheduleSeenBroadcast(500);
      }).catch(() => { replayingRef.current = false; setStatus('房间状态恢复失败，请重试连接'); });
    });

    socket.on('room:msg', (envelope) => {
      void ingress(async () => {
      if (socketRef.current !== socket || roomClosedRef.current) return;
      setEnvelopes((previous) => [...previous.slice(-499), envelope]);
      await handleEnvelope(envelope);
      }).catch(() => setStatus('房间消息恢复失败'));
    });

    socket.on('presence:update', (nextParticipants) => {
      if (socketRef.current !== socket || roomClosedRef.current) return;
      const list = Array.isArray(nextParticipants) ? nextParticipants : [];
      setParticipants(list);
      const viewers = new Map();
      for (const participant of list) {
        if (participant.isComputer) continue;
        viewers.set(participant.userId || participant.clientId, participant);
      }
      const userIds = new Set(viewers.keys());
      const known = presenceUsersRef.current;
      let changed = userIds.size !== known.size;
      if (!changed) {
        for (const id of userIds) {
          if (!known.has(id)) { changed = true; break; }
        }
      }
      presenceUsersRef.current = userIds;
      const clientIds = new Set(list.map(participant => participant.clientId).filter(Boolean));
      for (const id of [...peerSeenRef.current.keys()]) {
        if (!clientIds.has(id)) peerSeenRef.current.delete(id);
      }
      if (changed) scheduleSeenBroadcast(700);
    });

    socket.on('agent:status', (nextStatus) => {
      if (socketRef.current !== socket || roomClosedRef.current) return;
      agentConnectedRef.current = Boolean(nextStatus?.connected);
      setAgentConnected(Boolean(nextStatus?.connected));
      const label = '电脑端';
      setStatus(nextStatus?.connected ? `${label}已连接` : `${label}已断开`);
    });

    socket.on('room:reconnecting', () => {
      if (socketRef.current !== socket || roomClosedRef.current) return;
      setRoomState('reconnecting');
      setClockState('stale');
      setJoinConnecting(false);
      setStatus('正在重连房间');
    });

    socket.on('room:recovered', () => {
      if (socketRef.current !== socket || roomClosedRef.current) return;
      setRoomState('connected');
      setJoinConnecting(false);
      clockSampleAtRef.current = 0;
      setClockState('stale');
      setStatus('房间连接已恢复');
      void ingress(async () => { await requestRecovery(); pingClock(); applyPlayback(playbackRef.current); });
    });

    socket.on('room:closed', (payload) => {
      if (socketRef.current !== socket) return;
      handleRoomClosed(
        payload?.reason === 'owner_closed'
          ? '房间已被房主销毁'
          : payload?.reason === 'idle_timeout'
            ? '房间暂停或无人活动超过 30 分钟，已自动销毁'
            : payload?.reason === 'expired_or_deleted' ? '房间已过期或被销毁' : '房间已结束',
      );
    });

    socket.on('disconnect', () => {
      if (socketRef.current !== socket || roomClosedRef.current) return;
      setClockState('stale');
      if (joinedRef.current && socket.active !== false) {
        setRoomState('reconnecting');
        setStatus('正在重连房间');
      } else if (!joinedRef.current) {
        setRoomState('error');
        setStatus('与服务器断开');
      }
    });

    socket.on('connect_error', (err) => {
      if (socketRef.current !== socket || roomClosedRef.current) return;
      setClockState('stale');
      setRoomState(joinedRef.current ? 'reconnecting' : 'error');
      setStatus(`连接失败：${err.message}`);
    });
  }

  // Re-entering a room URL after reload is enough to reconnect. Private rooms
  // only do this when the invitation supplied (or the user entered) a key.
  useEffect(() => {
    if (!keyReady || !roomKey || joined || roomClosed) return;
    const marker = `${roomId}:${roomKey}`;
    if (autoJoinKeyRef.current === marker) return;
    autoJoinKeyRef.current = marker;
    joinRoom();
  }, [keyReady, roomKey, roomId, joined, roomClosed]);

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

  function stampIntent(event) {
    const fields = eventFields(event, currentItemRef.current?.id || '');
    if (!fields.length || event.version) return event;
    if (fields.some(field => field !== 'queue')) {
      clearTimeout(futureStartRef.current);
      waitRef.current = null;
    }
    const version = intentClockRef.current.next();
    const generation = fields.includes('selection') ? generationOf(version) : roomSyncRef.current.generation;
    const next = { ...event, version, generation };
    acceptIntent(roomSyncRef.current, next, { local: true, currentItemId: currentItemRef.current?.id || '' });
    return next;
  }

  async function sendSignal(event, slot) {
    const socket = socketRef.current;
    const cipher = cipherRef.current;
    if (!socket?.connected || !socket.signalSupported || !cipher || roomClosedRef.current) return false;
    try {
      const payload = { ...event, protocol: SYNC_PROTOCOL };
      // Base64 ciphertext + IV/AAD/envelope overhead must fit the 64KiB wire cap.
      if (new TextEncoder().encode(JSON.stringify(payload)).length > 46000) return false;
      const seq = ++clientSeqRef.current;
      sessionStorage.setItem('wt:clientSeq', String(seq));
      const envelope = await cipher.seal(clientIdRef.current, seq, payload, { channel: 'signal', slot, sessionId: sessionIdRef.current });
      if (socket !== socketRef.current || roomClosedRef.current) return false;
      return await new Promise(resolve => {
        let finished = false;
        const finish = ok => { if (finished) return; finished = true; clearTimeout(timer); resolve(ok); };
        const timer = setTimeout(() => { socket.signalSupported = false; finish(false); }, 1800);
        const result = socket.emit('room:signal', envelope, ack => {
          if (!ack?.ok) socket.signalSupported = false;
          finish(Boolean(ack?.ok));
        });
        if (result?.then) result.then(ack => { if (ack && !ack.ok) socket.signalSupported = false; finish(ack?.ok !== false); }, () => { socket.signalSupported = false; finish(false); });
      });
    } catch { return false; }
  }

  function recoveryBundle() {
    return { items: queueRef.current, index: queueCursorRef.current,
      playback: playbackRef.current && { ...playbackRef.current, generation: roomSyncRef.current.generation },
      generation: roomSyncRef.current.generation, versions: { ...roomSyncRef.current.versions } };
  }

  async function requestRecovery() {
    if (!socketRef.current?.signalSupported) return;
    const pending = { requestId: randomId('sync-'), revision: roomSyncRef.current.revision, best: null };
    recoveryRef.current = pending;
    await sendSignal({ type: 'SYNC_REQUEST', requestId: pending.requestId, targetClient: clientIdRef.current, targetSession: sessionIdRef.current }, 'request');
    await new Promise(resolve => setTimeout(resolve, RECOVERY_MS));
    if (recoveryRef.current !== pending || roomClosedRef.current) return;
    recoveryRef.current = null;
    const state = pending.best;
    if (state && recoveryWins(roomSyncRef.current, state, pending.revision, MAX_QUEUE_ITEMS)) {
      const items = sanitizeItems(state.items, MAX_QUEUE_ITEMS);
      if (items.length !== state.items.length) return;
      if (state.playback && (typeof state.playback.paused !== 'boolean' || !Number.isFinite(state.playback.rate) || state.playback.rate < 0.5 || state.playback.rate > 2 || state.playback.positionMs < 0)) return;
      Object.values(state.versions).forEach(v => intentClockRef.current.observe(v));
      roomSyncRef.current.versions = state.versions;
      roomSyncRef.current.generation = state.generation;
      if (!state.playback) { commitQueue([]); queueCursorRef.current = -1; setQueueCursor(-1); currentItemRef.current = null; setCurrentItem(null); playbackRef.current = null; setPlayback(null); return; }
      showItem(items, state.index, { paused: true, generation: state.generation });
      playbackRef.current = state.playback;
      setPlayback(state.playback);
    } else if (!currentItemRef.current) setStatus('恢复窗口结束，房间播放状态未知');
  }

  async function handleSignal(envelope) {
    if (!envelope || !cipherRef.current || envelope.expiresAt <= serverNow() || envelope.expiresAt > envelope.serverTime + 10000) return;
    const key = `${envelope.senderId}/${envelope.sessionId}/${envelope.slot}`;
    if ((signalSeenRef.current.get(key) || 0) >= envelope.clientSeq) return;
    try {
      const event = await cipherRef.current.open(envelope, { channel: 'signal' });
      if (event.protocol !== SYNC_PROTOCOL || envelope.expiresAt <= serverNow()) return;
      signalSeenRef.current.set(key, envelope.clientSeq);
      if (signalSeenRef.current.size > 200) signalSeenRef.current.delete(signalSeenRef.current.keys().next().value);
      if (event.type === 'STATUS' && envelope.slot === 'status') {
        peerStatusRef.current.set(envelope.senderId, { status: event, serverTime: envelope.serverTime, expiresAt: envelope.expiresAt, sessionId: envelope.sessionId });
        setPeerStatusTick(n => n + 1);
      } else if (event.type === 'SYNC_REQUEST' && envelope.slot === 'request' && joinedRef.current && !replayingRef.current
        && event.targetClient === envelope.senderId && event.targetSession === envelope.sessionId) {
        const response = { type: 'SYNC_STATE', requestId: event.requestId, targetClient: event.targetClient, targetSession: event.targetSession, state: recoveryBundle() };
        if (new TextEncoder().encode(JSON.stringify(response)).length > 46000) {
          void sendSignal({ ...response, state: undefined, unavailable: 'too-large' }, 'response');
        } else void sendSignal(response, 'response');
      } else if (event.type === 'SYNC_STATE' && envelope.slot === 'response') {
        const pending = recoveryRef.current;
        if (!pending || event.requestId !== pending.requestId || event.targetClient !== clientIdRef.current || event.targetSession !== sessionIdRef.current) return;
        if (recoveryWins(roomSyncRef.current, event.state, pending.revision, MAX_QUEUE_ITEMS)
          && (!pending.best || recoveryWins({ ...roomSyncRef.current, versions: pending.best.versions }, event.state, pending.revision, MAX_QUEUE_ITEMS))) pending.best = event.state;
      }
    } catch { /* Ephemeral corruption must not poison durable replay. */ }
  }

  function publishStatus() {
    if (soloRoomRef.current) return;
    if (!joinedRef.current || replayingRef.current || signalBusyRef.current || !socketRef.current?.signalSupported || roomClosedRef.current) return;
    const video = videoRef.current;
    const state = roomSyncRef.current;
    const now = serverNow();
    const event = { type: 'STATUS', enabled: localPlaybackEnabledRef.current, visible: !document.hidden,
      restored: !recoveryRef.current, generation: state.generation, itemId: currentItemRef.current?.id || '',
      playbackVersion: state.versions.playback, positionMs: (video?.currentTime || 0) * 1000, sampleAt: now,
      clockFresh: clockIsFresh(clockSampleAtRef.current, Date.now()), paused: video?.paused ?? true,
      buffering: bufferingRef.current, gesture: autoplayBlockedRef.current, error: Boolean(video?.error),
      bufferedAhead: video ? bufferedAhead(video) : 0,
      ready: localPlaybackEnabledRef.current && !document.hidden && mediaReady(video, expectedSourceRef.current, autoplayBlockedRef.current, roomPositionMs(playbackRef.current, now) / 1000) };
    const key = JSON.stringify({ ...event, positionMs: 0, sampleAt: 0, bufferedAhead: 0 });
    const last = statusSentRef.current;
    if (now - last.at < 500 || (key === last.key && now - last.at < 3000)) return;
    statusSentRef.current = { at: now, key };
    signalBusyRef.current = true;
    void sendSignal(event, 'status').finally(() => { signalBusyRef.current = false; });
  }

  function tickCoordination() {
    if (soloRoomRef.current) return;
    const wait = waitRef.current;
    if (!wait || roomClosedRef.current || !localPlaybackEnabledRef.current || document.hidden || replayingRef.current) return;
    if (wait.generation !== roomSyncRef.current.generation) { waitRef.current = null; return; }
    const self = `${clientIdRef.current}/${sessionIdRef.current}`;
    const expiredFallback = serverNow() >= wait.deadline + 5000
      && wait.eligible.filter(key => participantsRef.current.some(p => `${p.clientId}/${p.sessionId}` === key)).sort()[0] === self;
    if (expiredFallback || readinessDecision(wait, peerStatusRef.current, participantsRef.current, serverNow(), self)) {
      waitRef.current = null;
      completedAdvancesRef.current.add(wait.advanceId);
      if (completedAdvancesRef.current.size > 100) completedAdvancesRef.current.delete(completedAdvancesRef.current.values().next().value);
      broadcastPlayback({ paused: false, positionMs: 0, advanceId: wait.advanceId,
        anchorServerMs: serverNow() + Math.min(1000, Math.max(250, clockRttRef.current * 2)) });
    }
  }

  function sendEvent(event, validate = () => true) {
    event = stampIntent(event);
    const cipher = cipherRef.current;
    const socket = socketRef.current;
    const send = () => sendRoomEvent({
      event, cipher, socket, validate,
      isCurrent: () => socketRef.current === socket && cipherRef.current === cipher && !roomClosedRef.current,
      seal: async () => {
        clientSeqRef.current += 1;
        sessionStorage.setItem('wt:clientSeq', String(clientSeqRef.current));
        return cipher.seal(clientIdRef.current, clientSeqRef.current, event);
      },
    });
    const result = sendChainRef.current.then(send, send).then(outcome => {
      if (!outcome.ok) {
        setStatus(outcome.message);
        if (event.advance && waitRef.current?.advanceId === event.advance.advanceId) {
          waitRef.current = null;
          void requestRecovery();
        }
      }
      return outcome;
    });
    sendChainRef.current = result;
    return result;
  }

  function broadcastPlayback(patch = {}) {
    const video = videoRef.current;
    const current = playbackRef.current;
    if (!current || !currentItemRef.current) return;
    const intent = stampIntent({ type: MSG.PLAYBACK });
    const next = {
      ...current,
      ...intent,
      positionMs: Math.round(video && localPlaybackEnabledRef.current
        ? video.currentTime * 1000 : roomPositionMs(current, serverNow())),
      anchorServerMs: serverNow(),
      updatedBy: clientIdRef.current,
      ...patch,
    };
    playbackRef.current = next;
    localAnchorRef.current = { at: Date.now(), anchorServerMs: next.anchorServerMs };
    setPlayback(next);
    applyPlayback(next);
    sendEvent({ type: MSG.PLAYBACK, ...next });
  }

  function sendSeek(positionSeconds) {
    const current = playbackRef.current;
    if (!current) return;
    const intent = stampIntent({ type: MSG.PLAYBACK });
    const next = {
      ...current,
      ...intent,
      positionMs: Math.round(Math.max(0, positionSeconds) * 1000),
      anchorServerMs: serverNow(),
      updatedBy: clientIdRef.current,
    };
    playbackRef.current = next;
    localAnchorRef.current = { at: Date.now(), anchorServerMs: next.anchorServerMs };
    setPlayback(next);
    setPositionMs(next.positionMs);
    // Reconcile the local video with the merged room state. A remote play/pause
    // stashed mid-drag lives in `next`; it must drive this device too, not just
    // survive in the broadcast. With drift ~0 after the explicit seek this is a
    // no-op save for the pause/play itself.
    applyPlayback(next);
    // Coalesce the room broadcast: a fast scrub or key-repeat seeking lands
    // locally each step, but the room needs one PLAYBACK carrying the last
    // landed position rather than a flood of intermediate seeks.
    if (seekBroadcastTimerRef.current) clearTimeout(seekBroadcastTimerRef.current);
    seekBroadcastTimerRef.current = setTimeout(() => {
      seekBroadcastTimerRef.current = null;
      const latest = playbackRef.current;
      if (!latest) return;
      // An explicit seek is followed immediately by every viewer instead of
      // waiting for the loose drift thresholds.
      sendEvent({ type: MSG.PLAYBACK, ...latest, seek: true });
    }, 220);
  }

  async function togglePlay() {
    if (Date.now() - suppressClickRef.current < 500) return;
    if (!localPlaybackEnabledRef.current) {
      if (playbackRef.current) broadcastPlayback({ paused: !playbackRef.current.paused });
      return;
    }
    const video = videoRef.current;
    if (!video || !playbackRef.current) return;
    const nextPaused = !video.paused;
    if (nextPaused) {
      video.pause();
      setStatus('已暂停');
    } else {
      const ok = await playVideo({ userGesture: true });
      if (!ok) return;
      setStatus(isSoloRoom ? '正在播放' : '正在同步播放');
    }
    broadcastPlayback({ paused: nextPaused });
  }

  function toggleMute() {
    const video = videoRef.current;
    if (!video) return;
    if (video.muted) {
      video.muted = false;
      soundEnabledRef.current = true;
      userMutedRef.current = false;
      setSoundPrompt(false);
      setIsMuted(false);
      setStatus('声音已开启');
      if (playbackRef.current?.paused === false) {
        void video.play().catch(() => {});
      }
    } else {
      video.muted = true;
      soundEnabledRef.current = false;
      userMutedRef.current = true;
      setSoundPrompt(false);
      setIsMuted(true);
      setStatus('已静音');
    }
  }

  // Skip ±10 s using the same shared-position path as the slider, so the other
  // devices follow immediately. The local element seeks first for instant
  // feedback; the sync loop then trims any remaining difference.
  function seekBy(seconds) {
    const current = playbackRef.current;
    const video = videoRef.current;
    const local = Boolean(video && localPlaybackEnabledRef.current);
    const from = local
      ? video.currentTime
      : current
        ? roomPositionMs(current, serverNow()) / 1000
        : 0;
    const knownDuration = local && Number.isFinite(video.duration) && video.duration > 0
      ? video.duration
      : duration;
    const limit = knownDuration > 0 ? knownDuration - 0.1 : Infinity;
    const target = Math.min(Math.max(0, from + seconds), Math.max(0, limit));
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
      setVariantIndex(next === 'data' ? item.variants.length - 1 : 0);
      setMediaError('');
      setStatus(next === 'data' ? '已切换到流畅画质' : '已切换到最高画质');
    }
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

  async function renameRoom(event) {
    event.preventDefault();
    if (!ownerToken) return;
    const nextName = manageName.trim();
    if (!nextName) {
      setManageError('名称不能为空');
      return;
    }
    setManageBusy(true);
    setManageError('');
    try {
      const response = await fetch(`${SERVER_URL}/api/rooms/${roomId}`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'X-Owner-Token': ownerToken,
        },
        body: JSON.stringify({ name: nextName }),
      });
      if (response.status === 403) throw new Error('这个浏览器没有房主权限');
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const data = await response.json();
      setRoomInfo((previous) => (previous ? { ...previous, name: data.name } : previous));
      setManageName(data.name);
      setStatus('房间名称已更新');
    } catch (err) {
      setManageError(`保存失败：${err.message}`);
    } finally {
      setManageBusy(false);
    }
  }

  async function destroyRoom() {
    if (!ownerToken) return;
    setManageBusy(true);
    setManageError('');
    try {
      const response = await fetch(`${SERVER_URL}/api/rooms/${roomId}`, {
        method: 'DELETE',
        headers: { 'X-Owner-Token': ownerToken },
      });
      if (response.status === 403) throw new Error('这个浏览器没有房主权限');
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      handleRoomClosed('房间已销毁');
    } catch (err) {
      setManageError(`销毁失败：${err.message}`);
      setManageBusy(false);
    }
  }

  function onVideoClick(event) {
    if (Date.now() - suppressClickRef.current < 500) return;
    // In fullscreen a click controls the overlay itself: hide it while the
    // picture is visible, bring it back on the next click. Playback keeps
    // running, so the video is never interrupted by looking for a button.
    if (isFullscreen || theater) {
      toggleControls();
      return;
    }
    // A tap on a phone is usually just a tap, not a request to pause. Only a
    // fine pointer (mouse/trackpad) toggles playback; touch users use the
    // transport buttons, which stay reachable in fullscreen.
    const coarse = event?.pointerType
      ? event.pointerType === 'touch'
      : window.matchMedia('(pointer: coarse)').matches;
    if (coarse) return;
    void togglePlay();
  }

  function onTouchStart(event) {
    // A touch on the picture is an accidental tap far more often than a
    // play/pause request. Suppress the synthetic click that follows; playback
    // is controlled by the transport buttons. Vertical swipes are deliberately
    // not a channel-change gesture: tapping or resting a thumb on the video
    // must never skip to another video.
    if (event?.target?.closest?.('button, a, input, label, [role="button"]')) return;
    suppressClickRef.current = Date.now();
    if (isFullscreen || theater) toggleControls();
    else wakeControls();
  }

  function handleRoomClosed(message = '房间已结束') {
    clearTimeout(futureStartRef.current);
    waitRef.current = null;
    recoveryRef.current = null;
    if (roomClosedRef.current) return;
    roomClosedRef.current = true;
    joinedRef.current = false;
    setRoomClosed(true);
    setJoined(false);
    setJoinConnecting(false);
    setRoomState('closed');
    setClockState('stale');
    setStatus(message);
    try {
      socketRef.current?.disconnect();
    } catch {
      // Ignore.
    }
    const doc = document;
    const active = doc.fullscreenElement || doc.webkitFullscreenElement;
    if (active) {
      const exit = doc.exitFullscreen || doc.webkitExitFullscreen;
      try {
        const result = exit?.call(doc);
        if (result?.catch) result.catch(() => {});
      } catch {
        // Ignore; the fullscreenchange listener settles the state.
      }
    }
    setTheater(false);
    sessionStorage.removeItem(`wt:key:${roomId}`);
    localStorage.removeItem(`wt:owner:${roomId}`);
    setOwnerToken('');
  }

  // End of the buffered range that covers `position` (with a small margin), or
  // 0 when the media has not buffered that far. Reading ranges here is cheap and
  // not subject to the decode stalls a play()/seek would trigger.
  function bufferedEndAt(position, video) {
    const el = video || videoRef.current;
    if (!el || !position || position <= 0) return 0;
    try {
      const ranges = el.buffered;
      for (let i = 0; i < ranges.length; i += 1) {
        if (ranges.start(i) <= position + 0.2 && ranges.end(i) >= position - 0.2) {
          const end = ranges.end(i);
          bufferedRangeEndRef.current = end;
          return end;
        }
      }
    } catch {
      // The source may have been replaced mid-read.
    }
    return bufferedRangeEndRef.current;
  }

  // Keep the buffer overlay in sync with how far ahead media is actually
  // loaded. Reads `video.buffered` cheaply and stores the playhead-carried end.
  function sampleBuffer() {
    const video = videoRef.current;
    if (!video) return;
    const end = bufferedEndAt(video.currentTime, video);
    setBufferedEnd(end > 0 ? end : 0);
  }

  function beginSeek() {
    pointerActiveRef.current = true;
    seekingRef.current = true;
    seekValueRef.current = videoRef.current?.currentTime || 0;
    bufferedEndAt(seekValueRef.current);
  }

  function onSeek(event) {
    const value = Number(event.target.value);
    if (!Number.isFinite(value)) return;
    if (seekingRef.current && value === seekValueRef.current) return;
    if (!seekingRef.current && value === seekCommittedRef.current.value && Date.now() - seekCommittedRef.current.at < 100) return;
    seekingRef.current = true;
    seekValueRef.current = value;
    setPositionMs(value * 1000);

    // Live seek: while a finger is on the bar, positions that are already
    // buffered jump the picture immediately (throttled) instead of waiting for
    // release. Unbuffered positions are still previewed only, so a fast scrub
    // never floods the network with a seek far ahead of the buffer.
    const el = videoRef.current;
    const now = Date.now();
    const buffered = bufferedEndAt(value, el);
    const ready = (el?.readyState ?? 0) >= 2;
    const fresh = ready && value > 0 && buffered > 0 && value <= buffered;
    if (pointerActiveRef.current && fresh && (!el?.seeking)
      && (now - seekLiveRef.current.at >= 140 || value < seekLiveRef.current.value - 2)) {
      seekLiveRef.current = { at: now, value };
      el.currentTime = value;
      setPositionMs(value * 1000);
    }

    // Some mobile browsers fire only one change event on release, and some
    // fire a trailing change after pointerup. Commit from a timer if no
    // pointerup reaches us, so the shared position can never stay stale.
    if (seekFallbackTimerRef.current) clearTimeout(seekFallbackTimerRef.current);
    seekFallbackTimerRef.current = setTimeout(() => {
      seekFallbackTimerRef.current = null;
      if (!pointerActiveRef.current) endSeek();
    }, 420);
  }

  // Keyboard commit is debounced so a held arrow key, which steps onSeek many
  // times as it repeats, lands a single seek carrying the final position.
  function commitSeekDebounced() {
    if (seekKeyDebounceRef.current) clearTimeout(seekKeyDebounceRef.current);
    seekKeyDebounceRef.current = setTimeout(() => {
      seekKeyDebounceRef.current = null;
      if (seekingRef.current) endSeek();
    }, 150);
  }

  function endSeek() {
    if (!seekingRef.current) return;
    // Some mobile browsers only commit the range value on release. Read it
    // back from the DOM so the final position can never fall back to the value
    // from before the drag.
    const inputValue = Number(seekInputRef.current?.value);
    if (Number.isFinite(inputValue)) seekValueRef.current = inputValue;
    const value = seekValueRef.current;
    seekCommittedRef.current = { value, at: Date.now() };
    seekingRef.current = false;
    pointerActiveRef.current = false;
    clearSeekTimers();
    seekLiveRef.current.value = null;
    try {
      if (videoRef.current) videoRef.current.currentTime = value;
      correctionRef.current = { lastSeekAt: serverNow() };
    } catch {
      // Metadata may not be ready yet.
    }
    setPositionMs(value * 1000);
    sendSeek(value);
  }

  useEffect(() => {
    function finishAnywhere() {
      pointerActiveRef.current = false;
      if (seekingRef.current) endSeek();
    }
    function releasePointer() {
      pointerActiveRef.current = false;
    }
    window.addEventListener('pointerup', finishAnywhere);
    window.addEventListener('touchend', finishAnywhere);
    window.addEventListener('touchcancel', finishAnywhere);
    window.addEventListener('blur', releasePointer);
    return () => {
      window.removeEventListener('pointerup', finishAnywhere);
      window.removeEventListener('touchend', finishAnywhere);
      window.removeEventListener('touchcancel', finishAnywhere);
      window.removeEventListener('blur', releasePointer);
      // A pending seek commit or playback broadcast must not touch a torn-down
      // component. Guarded lest the timers fire after unmount.
      if (seekFallbackTimerRef.current) { clearTimeout(seekFallbackTimerRef.current); seekFallbackTimerRef.current = null; }
      if (seekKeyDebounceRef.current) { clearTimeout(seekKeyDebounceRef.current); seekKeyDebounceRef.current = null; }
      if (seekBroadcastTimerRef.current) { clearTimeout(seekBroadcastTimerRef.current); seekBroadcastTimerRef.current = null; }
    };
  }, []);

  function onLoadedMetadata(event) {
    const video = videoRef.current;
    if (!video) return;
    if (event?.currentTarget !== video || video.dataset.itemId !== currentItemRef.current?.id) return;
    if (video.videoWidth > 0 && video.videoHeight > 0) {
      setVideoAspect(Math.min(3, Math.max(0.33, video.videoWidth / video.videoHeight)));
    }
    setDuration(Number.isFinite(video.duration) ? video.duration : 0);
    if (!seekingRef.current) applyPlayback(playbackRef.current);
  }

  function onVideoError() {
    // Swapping src fires abort/emptied events; only a real MediaError should
    // advance the variant or cover the player.
    if (!videoRef.current?.error) return;
    setMediaError('');
    setLoading(false);
    const variants = currentItem?.variants || [];
    if (variantIndex + 1 < variants.length) {
      setVariantIndex((index) => index + 1);
      setStatus('当前清晰度不可用，正在尝试下一档');
      return;
    }
    // In data-saving mode we started from the lowest bitrate. Before giving
    // up, fall back to the highest variant — it is a different encode and may
    // be the one this phone can actually decode.
    if (qualityPref === 'data' && variantIndex > 0) {
      setVariantIndex(0);
      setStatus('流畅画质不可用，正在尝试最高画质');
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
    setStatus('所有清晰度都播放失败：直链可能过期，或手机网络无法访问 video.twimg.com');
  }

  function retryVideo() {
    setMediaError('');
    setLoading(true);
    setBuffering(true);
    bufferingRef.current = true;
    setVariantIndex(preferredVariantIndex(currentItemRef.current));
    setMediaRetry((count) => count + 1);
    setStatus('正在重新加载视频');
  }

  function resolveTweet(event) {
    event?.preventDefault();
    const id = extractTweetIds(tweetId)[0];
    if (!id) {
      setStatus('没有识别到推文，请粘贴 /status/<id> 形式的 X 链接');
      return;
    }
    if (!agentConnectedRef.current) {
      setStatus('电脑端解析端不在线，请先让电脑端连接扩展');
      return;
    }
    sendEvent({
      type: MSG.AGENT_FETCH,
      requestId: randomId('r-'),
      tweetId: id,
      mode: 'play',
    });
    setStatus(
      roleRef.current === 'viewer'
        ? '已把链接交给电脑端解析'
        : '已请求扩展解析',
    );
  }

  async function addLinksToQueue() {
    if (actionBusyRef.current) return;
    const ids = extractTweetIds(bulkLinks);
    if (!ids.length) { setDialogError('没有识别到推文链接或 ID，请检查输入'); return; }
    if (!agentConnectedRef.current) { setDialogError('电脑端解析端不在线，请先连接扩展'); return; }
    actionBusyRef.current = true;
    setBulkBusy(true);
    setDialogError('');
    let sent = 0;
    try {
      for (const tweetIdValue of ids) {
        const result = await sendEvent({ type: MSG.AGENT_FETCH, requestId: randomId('r-'), tweetId: tweetIdValue, mode: 'append' });
        if (!result.ok) break;
        sent++;
      }
      if (sent === ids.length) {
        setBulkLinks('');
        setBulkOpen(false);
        setStatus(`已发送 ${sent} 条解析请求，成功解析后会加入队列`);
      } else {
        setBulkLinks(ids.slice(sent).join('\n'));
        setDialogError(`已发送 ${sent} 条，其余请求未发出；输入已保留，可恢复连接后重试`);
      }
    } finally {
      actionBusyRef.current = false;
      setBulkBusy(false);
    }
  }

  function sendChat(event) {
    event.preventDefault();
    const text = chatInput.trim();
    if (!text) return;
    sendEvent({ type: MSG.CHAT, text: text.slice(0, 500) });
    setChatInput('');
  }

  async function copyInvite() {
    // Public rooms derive their key from the room id, so the invitation is
    // just the room URL. Private rooms keep the key in the URL fragment.
    const url = isPublicRoom
      ? `${location.origin}/r/${roomId}`
      : `${location.origin}/r/${roomId}#k=${roomKey}`;
    if (navigator.share && window.matchMedia('(pointer: coarse)').matches) {
      try {
        await navigator.share({
          title: 'WatchTogether',
          text: isPublicRoom ? '一起看 X 视频（公开房间）' : isSoloRoom ? 'WatchTogether 私人房间' : '一起看 X 视频',
          url,
        });
        setStatus('链接已分享');
        return;
      } catch (err) {
        if (err?.name === 'AbortError') return;
      }
    }
    try {
      await navigator.clipboard.writeText(url);
      setStatus(isPublicRoom
        ? '公开房间链接已复制，任何拿到链接的人都能加入。'
        : isSoloRoom
          ? '房间链接已复制。在电脑上用「电脑」账号打开，解析端就能接入这个房间。'
          : '邀请链接已复制。链接里包含房间密钥，只发给一起看的人。');
    } catch {
      setStatus(`复制失败，请手动复制：${url}`);
    }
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

  function useManualKey(event) {
    event?.preventDefault();
    const next = manualKey.trim();
    if (!next) return;
    sessionStorage.setItem(`wt:key:${roomId}`, next);
    setRoomKey(next);
  }

  useEffect(() => {
    const timer = setInterval(() => {
      if (!clockIsFresh(clockSampleAtRef.current, Date.now())) setClockState('stale');
      sampleMedia();
      publishStatus();
      tickCoordination();
      setPeerStatusTick(n => n + 1);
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
  }, []);

  useEffect(() => {
    if (!localPlaybackEnabled) {
      setAutoplayBlocked(false);
      setSoundPrompt(false);
      setMediaError('');
    }
  }, [localPlaybackEnabled]);

  useEffect(() => {
    if (!mediaRetry) return;
    videoRef.current?.load();
  }, [mediaRetry]);

  useEffect(() => {
    function onKeyDown(event) {
      if (event.defaultPrevented || document.querySelector('dialog[open]')) return;
      const target = event.target;
      const tag = target?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || target?.isContentEditable) return;
      if (event.key === 'ArrowDown' || event.key === 'j' || event.key === 'J') {
        event.preventDefault();
        queueNext();
      } else if (event.key === 'ArrowUp' || event.key === 'k' || event.key === 'K') {
        event.preventDefault();
        queuePrev();
      } else if (event.key === 'Escape') {
        // Native fullscreen handles its own Escape; this closes the iOS
        // fixed-overlay fallback.
        setTheater(false);
      }
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const nextItem = queueCursor >= 0 ? queue[queueCursor + 1] || null : queue[0] || null;
  const nextVariant = nextItem?.variants?.length
    ? nextItem.variants[qualityPref === 'data' ? nextItem.variants.length - 1 : 0]
    : null;
  const prefetchUrl = localPlaybackEnabled && joined ? nextVariant?.url || '' : '';
  const prefetchRef = useRef(null);

  // Warm the exact variant that showItem will use next. The scheduler watches
  // media seconds, not a fixed timer: it reduces speculative loading whenever
  // the visible video is still filling, stops once the next item has a useful head
  // start, and does nothing on Save-Data or a slow mobile link. A solo room has
  // one player, so it starts prefetching earlier and with a smaller head: the
  // bytes are only for the local screen, not for a room of viewers sharing one
  // connection budget.
  useEffect(() => {
    const video = prefetchRef.current;
    if (!video || !prefetchUrl || !joined) return undefined;
    const connection = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
    const effectiveType = String(connection?.effectiveType || '');
    if (connection?.saveData || /(^|-)2g$/.test(effectiveType) || effectiveType === '3g') {
      return undefined;
    }
    if (document.visibilityState !== 'visible') return undefined;

    const minStartSeconds = isSoloRoom ? 1.5 : PREFETCH_MIN_START_SECONDS;
    const headSeconds = isSoloRoom ? 2 : 8;

    let cancelled = false;
    let warming = false;
    let pollTimer = 0;

    function bufferedSeconds() {
      try {
        const ranges = video.buffered;
        const end = ranges.length ? ranges.end(ranges.length - 1) : 0;
        return video.duration && Number.isFinite(video.duration)
          ? Math.min(end, video.duration)
          : end;
      } catch {
        return 0;
      }
    }

    function schedule(delay) {
      window.clearTimeout(pollTimer);
      pollTimer = window.setTimeout(tick, delay);
    }

    function tick() {
      if (cancelled) return;
      if (document.visibilityState !== 'visible') {
        video.preload = 'metadata';
        schedule(3000);
        return;
      }
      if (bufferedSeconds() >= PREFETCH_TARGET_SECONDS) {
        video.preload = 'metadata';
        return;
      }
      const main = videoRef.current;
      const mainStarved = !main
        || main.paused
        || main.currentTime < minStartSeconds
        || bufferedAhead(main) < headSeconds
        || main.readyState < 3
        || main.seeking
        || bufferingRef.current;
      if (mainStarved) {
        // Changing preload is a browser hint, not a guaranteed network pause.
        // Keep src and buffered ranges: load() here would discard that work.
        video.preload = 'metadata';
        schedule(2500);
        return;
      }
      video.preload = 'auto';
      if (!warming) {
        warming = true;
        // Fetch without starting a second decoder. Attach src only after the
        // visible player has enough buffered media to spare the connection.
        video.src = prefetchUrl;
        video.load();
      }
      schedule(800);
    }

    // Let the current item start cleanly before the first prefetch request.
    const startTimer = window.setTimeout(tick, minStartSeconds * 1000);
    return () => {
      cancelled = true;
      window.clearTimeout(startTimer);
      window.clearTimeout(pollTimer);
      try {
        video.removeAttribute('src');
        video.load();
      } catch {
        // The element may already be detached.
      }
    };
  }, [prefetchUrl, joined, queueCursor, localPlaybackEnabled, isSoloRoom]);

  if (!roomKey && roomInfoState === 'loading') {
    return (
      <div className="gate">
        <header className="entry-top">
          <Brand />
          <ThemeToggle theme={theme} onToggle={toggleTheme} />
        </header>
        <main className="gate-main">
          <section className="gate-card" aria-labelledby="room-loading-title">
            <p className="eyebrow">房间 {roomId}</p>
            <h1 id="room-loading-title">正在读取房间</h1>
            <p className="panel-note" role="status">
              正在向服务器确认这是公开房间还是私人房间。公开房间会自动准备好密钥。
            </p>
          </section>
        </main>
      </div>
    );
  }

  if (!roomKey) {
    return (
      <div className="gate">
        <header className="entry-top">
          <Brand />
          <ThemeToggle theme={theme} onToggle={toggleTheme} />
        </header>
        <main className="gate-main">
          <section className="gate-card" aria-labelledby="key-title">
            <p className="eyebrow">房间 {roomId}</p>
            <h1 id="key-title">需要房间密钥</h1>
            {roomInfoState === 'error' ? (
              <p className="panel-note">
                没能从服务器读到房间信息。请确认服务器在线；私人房间仍可手动粘贴密钥。
              </p>
            ) : (
              <p className="panel-note">
                邀请链接应该长这样：<code>https://…/r/{roomId}#k=…</code>。
                密钥只放在 URL 片段里，不会发送给服务器。
              </p>
            )}
            <form onSubmit={useManualKey} className="form-stack">
              <label className="field">
                <span>手动粘贴密钥</span>
                <input
                  className="input"
                  value={manualKey}
                  onChange={(event) => setManualKey(event.target.value)}
                  autoComplete="off"
                  spellCheck={false}
                />
              </label>
              <button className="btn primary block" type="submit">使用密钥</button>
            </form>
            {keyError ? <p className="error" role="alert">{keyError}</p> : null}
            {roomInfoState === 'error' ? (
              <button
                type="button"
                className="text-button"
                onClick={() => setRoomInfoRetry((value) => value + 1)}
              >
                <Icon name="refresh" size={15} />
                重新读取房间信息
              </button>
            ) : null}
          </section>
        </main>
      </div>
    );
  }

  if (roomClosed) {
    return (
      <div className="gate">
        <header className="entry-top">
          <Brand />
          <ThemeToggle theme={theme} onToggle={toggleTheme} />
        </header>
        <main className="gate-main">
          <section className="gate-card" aria-labelledby="room-closed-title">
            <p className="eyebrow">房间 {roomId}</p>
            <h1 id="room-closed-title">房间已结束</h1>
            <p className="panel-note">
              房主销毁了这个房间，所有设备已离开。房间号、邀请链接和密钥都不再生效。
            </p>
            <a className="btn primary block" href="/">返回首页</a>
          </section>
        </main>
      </div>
    );
  }

  if (!joined) {
    return (
      <div className="gate">
        <header className="entry-top">
          <Brand />
          <ThemeToggle theme={theme} onToggle={toggleTheme} />
        </header>
        <main className="gate-main">
          <section className="gate-card" aria-labelledby="join-title">
            <div>
              <p className="eyebrow">
                {isPublicRoom ? '公开房间' : isSoloRoom ? '单人房间' : '房间'} {roomId}
              </p>
              <h1 id="join-title">
                {isPublicRoom && roomInfo?.name ? roomInfo.name : '加入放映'}
              </h1>
              <p className="panel-note">
                {isPublicRoom
                  ? '不需要密码。密钥由房间号推导，任何拿到房间号的人都能解码。'
                  : isSoloRoom
                    ? '只有你能进入。电脑端负责解析视频和队列，不参与人数。'
                    : `${ROOM_CAPACITY} 人以内 · 端到端加密 · 视频直连 X CDN`}
              </p>
            </div>

            <div className="gate-account">
              <span className="account-chip">
                {user.displayName}
                {user.isComputer ? <small>电脑端</small> : null}
              </span>
              <button type="button" className="text-button" onClick={onLogout}>换个账号</button>
            </div>

            {keyError ? <p className="error" role="alert">{keyError}</p> : null}

            <form
              className="form-stack"
              onSubmit={(event) => {
                event.preventDefault();
                joinRoom();
              }}
            >
              <button className="btn primary block" type="submit" disabled={!keyReady || joinConnecting}>
                {!keyReady ? '正在准备密钥' : joinConnecting ? '正在自动连接…' : '连接房间'}
              </button>
            </form>

            {roomState === 'error' && toastMessage ? (
              <p className="error" role="alert">
                {toastMessage}
                <button type="button" className="text-button" onClick={retryRoomConnection}>重试连接</button>
              </p>
            ) : null}

            {isPublicRoom ? (
              <p className="panel-note">
                公开房间的内容不保密。服务器仍然只转发密文，但密钥由房间号推导，
                能进这个房间的人都能解开。不要在这里放私密内容。
              </p>
            ) : null}

            {keyError ? (
              <details className="quiet-details" open>
                <summary>重新输入房间密钥</summary>
                <form onSubmit={useManualKey} className="form-stack">
                  <label className="field">
                    <span>邀请链接里 #k= 后面的内容</span>
                    <input
                      className="input"
                      value={manualKey}
                      onChange={(event) => setManualKey(event.target.value)}
                      autoComplete="off"
                      spellCheck={false}
                    />
                  </label>
                  <button className="btn secondary block" type="submit">使用这个密钥</button>
                </form>
              </details>
            ) : null}

            <details className="quiet-details">
              <summary>连接信息</summary>
              <p className="fineprint">
                服务器 <code>{SERVER_URL}</code><br />
                电脑端代理 <code>{AGENT_URL}</code>
              </p>
            </details>
          </section>
        </main>
      </div>
    );
  }

  const variant = currentItem?.variants?.[variantIndex] || null;
  expectedSourceRef.current = variant?.url ? new URL(variant.url, location.href).href : '';
  const progress = duration > 0 ? Math.min(100, Math.max(0, (positionMs / 1000 / duration) * 100)) : 0;
  const favoriteIds = favoriteIdSet(favorites);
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
  const syncStatus = syncStateInfo({
    roomState,
    localState: playbackState,
    sharedPaused: playback?.paused !== false,
  });
  const senderName = (senderId) => {
    if (senderId === 'agent') return '电脑端';
    return participants.find((participant) => participant.clientId === senderId)?.name
      || senderId.slice(0, 8);
  };

  return (
    <div className="app">
      <header className="topbar">
        <div className="topbar-left">
          <Brand compact onNavigate={() => socketRef.current?.disconnect()} />
          <span className="room-code" title="房间号">{roomId}</span>
          {isPublicRoom ? (
            <span className="room-badge" title={roomInfo?.name || '公开房间'}>
              公开
            </span>
          ) : null}
          {isSoloRoom ? (
            <span className="room-badge" title="单人房间，只有创建者能进入">单人</span>
          ) : null}
          <div className="members-menu" ref={membersMenuRef}>
            <button
              type="button"
              className={`presence ${membersOpen ? 'open' : ''}`}
              title={`${people.length} / ${capacity} 人`}
              aria-haspopup="true"
              aria-expanded={membersOpen}
              onClick={() => setMembersOpen(open => !open)}
            >
              <Icon name="users" size={14} />
              <span>{people.length}/{capacity}</span>
            </button>
            {membersOpen ? (
              <div className="members-popover" role="dialog" aria-label="房间成员">
                <div className="members-popover-head">
                  <strong>房间成员</strong>
                  <span className="meta">{people.length}/{capacity}</span>
                </div>
                {people.length ? (
                  <ul className="room-member-list">
                    {people.map(person => (
                      <li key={person.clientId}>
                        <span className={`status-dot ${person.isComputer ? 'on' : ''}`} />
                        <strong>{person.name || person.username || '成员'}</strong>
                        <span className="member-playback-status">{person.clientId === clientIdRef.current ? '本机' : peerPlaybackLabel(peerStatusRef.current.get(person.clientId), serverNow(), person)}</span>
                      </li>
                    ))}
                  </ul>
                ) : <p className="panel-note">当前没有在线成员</p>}
              </div>
            ) : null}
          </div>
        </div>
        <div className="topbar-right">
          <span
            className={`room-state ${roomStatus.tone}`}
            title="房间连接状态，不代表所有成员都已同步"
          >
            <span className={`status-dot ${roomStatus.tone === 'ready' ? 'on' : roomStatus.tone === 'error' ? 'off' : 'pending'}`} />
            <span>{roomStatus.label}</span>
          </span>
          {roomState === 'reconnecting' || roomState === 'error' ? (
            <button type="button" className="text-button room-retry" onClick={retryRoomConnection} disabled={joinConnecting}>
              {joinConnecting ? '重试中…' : '重试连接'}
            </button>
          ) : null}
          <span
            className="agent-state"
            title={agentConnected ? '电脑端解析端在线' : '电脑端解析端离线'}
          >
            <span className={`status-dot ${agentConnected ? 'on' : 'off'}`} />
            <span className="agent-prefix">解析端</span>
            <span>{agentConnected ? '在线' : '离线'}</span>
          </span>
          <button
            type="button"
            className="btn secondary invite-button"
            onClick={copyInvite}
            title={isSoloRoom ? '复制链接，在自己的其他设备上打开' : '复制邀请链接'}
          >
            <Icon name="link" size={16} />
            <span>{isSoloRoom ? '链接' : '邀请'}</span>
          </button>
          <span className="account-chip topbar-account" title="当前账号">
            {user.displayName}
            {user.isComputer ? <small>电脑端</small> : null}
          </span>
          <button
            type="button"
            className="icon-button"
            onClick={onLogout}
            title="退出登录"
            aria-label="退出登录"
          >
            <Icon name="x" size={16} />
          </button>
          <ThemeToggle theme={theme} onToggle={toggleTheme} />
        </div>
      </header>

      <main className="workspace">
        <section className="stage" aria-label="播放器">
          {currentItem ? (
            <>
              <div
                className={`player${isFullscreen ? ' is-fullscreen' : ''}${theater ? ' theater' : ''}${!controlsAwake ? ' controls-idle' : ''}`}
                ref={playerRef}
              >
                <div
                  className="video-frame"
                  style={{ '--aspect': videoAspect || 16 / 9 }}
                  onTouchStart={onTouchStart}
                >
                  {localPlaybackEnabled ? <video
                    key={isSoloRoom ? undefined : roomSyncRef.current.generation}
                    ref={videoRef}
                    data-item-id={currentItem.id}
                    src={variant?.url || ''}
                    poster={currentItem.poster || undefined}
                    playsInline
                    preload={isSoloRoom ? 'auto' : (waitRef.current?.generation === roomSyncRef.current.generation ? 'auto' : 'metadata')}
                    referrerPolicy="no-referrer"
                    onClick={onVideoClick}
                    onLoadStart={() => setLoading(true)}
                    onCanPlay={() => {
                      setMediaError('');
                      setLoading(false);
                      bufferingRef.current = false;
                      setBuffering(false);
                      sampleMedia();
                      applyPlayback(playbackRef.current);
                    }}
                    onPlaying={(event) => {
                      if (event.currentTarget.dataset.itemId !== currentItemRef.current?.id) return;
                      // Restarting (or resuming) is not a sync problem; give the
                      // opening frames the same quiet window as a fresh item.
                      startGraceUntilRef.current = Math.max(startGraceUntilRef.current, serverNow() + START_GRACE_MS);
                      setLoading(false);
                      bufferingRef.current = false;
                      setBuffering(false);
                      sampleMedia();
                      applyPlayback(playbackRef.current);
                    }}
                    onWaiting={() => {
                      bufferingRef.current = true;
                      setBuffering(true);
                    }}
                    onSeeking={() => {
                      bufferingRef.current = true;
                      setBuffering(true);
                      watchProgressRef.current.lastAt = 0;
                    }}
                    onSeeked={() => {
                      bufferingRef.current = false;
                      setBuffering(false);
                      sampleMedia();
                      applyPlayback(playbackRef.current);
                    }}
                    onPause={sampleMedia}
                    onPlay={() => {
                      sampleMedia();
                      const video = videoRef.current;
                      if (!video) return;
                      setIsMuted(video.muted);
                      if (!video.muted) {
                        setAutoplayBlocked(false);
                        setSoundPrompt(false);
                      }
                    }}
                    onVolumeChange={() => {
                      const video = videoRef.current;
                      if (!video) return;
                      setIsMuted(video.muted);
                      if (!video.muted) {
                        setAutoplayBlocked(false);
                        setSoundPrompt(false);
                      }
                    }}
                    onLoadedMetadata={(event) => { sampleBuffer(); onLoadedMetadata(event); }}
                    onProgress={sampleBuffer}
                    onEnded={(event) => {
                      if (!localPlaybackEnabledRef.current) return;
                      if (seekingRef.current) return;
                      const video = event.currentTarget;
                      const current = playbackRef.current;
                      if (!current || current.paused || !video) return;
                      if (video.dataset.itemId !== currentItemRef.current?.id) return;
                      // One elected viewer advances the room (or pauses it at the
                      // end of the queue). The others hold the last frame and
                      // follow that broadcast; racing everyone here is what made
                      // the ending jump back to the start.
                      const eligible = socketRef.current?.signalSupported
                        ? eligiblePeers(participantsRef.current, peerStatusRef.current, serverNow()) : null;
                      const self = `${clientIdRef.current}/${sessionIdRef.current}`;
                      if (eligible && eligible.length > 1 && eligible[0] !== self) return;
                      if (queueCursorRef.current + 1 < queueRef.current.length) {
                        queueNext(true);
                        return;
                      }
                      broadcastPlayback({
                        paused: true,
                        positionMs: Math.round((video.duration || 0) * 1000),
                      });
                      if (isSoloRoom) {
                        sendEvent({ type: MSG.QUEUE_EDIT, action: 'remove', itemId: currentItemRef.current?.id || '' });
                      } else {
                        setStatus('队列已经播完，可以用随机推荐补充或手动搜索');
                      }
                    }}
                    onTimeUpdate={(event) => {
                      if (seekingRef.current) return;
                      const video = event.currentTarget;
                      sampleMedia();
                      notePlaybackProgress(video);
                      setPositionMs(video.currentTime * 1000);
                      // A timeupdate proves that playback is progressing. A
                      // prior waiting event can outlive its matching playing
                      // event on some streamed sources, so clear stale UI then.
                      if (!video.paused && !video.seeking && video.readyState >= 3 && bufferingRef.current) {
                        bufferingRef.current = false;
                        setBuffering(false);
                        setLoading(false);
                      }
                    }}
                    onError={onVideoError}
                  /> : (
                    <div className="local-playback-off" role="status">
                      <Icon name="monitor" size={32} />
                      <strong>本机不播放视频</strong>
                      <span>{isSoloRoom ? '解析服务保持在线' : '解析与同步保持在线，其他设备继续播放'}</span>
                      <button type="button" className="btn secondary" onClick={() => changeHostPlayback(true)}>
                        开启本机播放
                      </button>
                    </div>
                  )}

                  {soundPrompt && !autoplayBlocked && !mediaError ? (
                    <button
                      type="button"
                      className="sound-pill"
                      onClick={(event) => {
                        event.stopPropagation();
                        void resumeFromGesture();
                      }}
                    >
                      <Icon name="volume-x" size={16} />
                      开启声音
                    </button>
                  ) : null}

                  {autoplayBlocked && !mediaError ? (
                    <button
                      type="button"
                      className="tap-gate"
                      onClick={(event) => {
                        event.stopPropagation();
                        void resumeFromGesture();
                      }}
                    >
                      <span className="tap-gate-icon"><Icon name="play" size={22} /></span>
                      <span className="tap-gate-label">点击开始播放</span>
                      <span className="tap-gate-note">手机浏览器需要一次触摸</span>
                    </button>
                  ) : null}

                  {mediaError ? (
                    <div className="media-error" role="alert">
                      <span className="media-error-icon"><Icon name="alert" size={22} /></span>
                      <strong>视频无法播放</strong>
                      <p>{mediaError}</p>
                      <p className="media-error-hint">
                        电脑能播、手机黑屏时，通常是手机网络无法访问 X 的 CDN
                        （video.twimg.com）。本应用只转发加密链接，不代理视频。
                      </p>
                      <div className="media-error-actions">
                        <button type="button" className="btn primary" onClick={retryVideo}>
                          重试
                        </button>
                        {variant?.url ? (
                          <a href={variant.url} target="_blank" rel="noreferrer">
                            打开直链
                            <Icon name="external" size={14} />
                          </a>
                        ) : null}
                      </div>
                    </div>
                  ) : null}

                  {(loading || buffering) && !mediaError && !autoplayBlocked && playback?.paused === false ? (
                    <div className="buffer-overlay" role="status" aria-live="polite">
                      <span className="buffer-spinner" aria-hidden="true" />
                      <span>{loading ? '载入中' : '缓冲中'}</span>
                    </div>
                  ) : null}

                  {debugVisible ? (
                    <div className="player-debug" aria-hidden="true">
                      {debugStats ? (
                        <>
                          <span>漂移 {debugStats.drift.toFixed(2)}s</span>
                          <span>目标 {debugStats.target.toFixed(1)}s</span>
                          <span>当前 {debugStats.current.toFixed(1)}s</span>
                          <span>缓存 {debugStats.buffered.toFixed(1)}s</span>
                          <span>就绪 {debugStats.readyState}</span>
                          <span>速率 {debugStats.rate.toFixed(2)}</span>
                          <span>时钟 ±{Math.round(debugStats.rtt / 2)}ms</span>
                          <span>{debugStats.buffering ? '缓冲' : '播放'}</span>
                        </>
                      ) : <span>等待播放数据…</span>}
                    </div>
                  ) : null}

                </div>

                <div className="transport" onPointerDown={wakeControls}>
                  <div className="seek-wrap">
                    <div
                      className="seek-buffer"
                      aria-hidden="true"
                      style={{
                        '--progress': `${progress}%`,
                        '--buffered': `${bufferedEnd > 0 && duration > 0 ? Math.min(100, (bufferedEnd / duration) * 100) : 0}%`,
                      }}
                    />
                    <input
                      ref={seekInputRef}
                      className="seek"
                      type="range"
                      min="0"
                      max={duration || 0}
                      step="0.1"
                      value={Math.min(positionMs / 1000, duration || 0)}
                      style={{ '--progress': `${progress}%` }}
                      aria-label="播放进度"
                      aria-valuetext={`${formatTime(positionMs / 1000)} / ${formatTime(duration)}`}
                      onPointerDown={beginSeek}
                      onPointerUp={endSeek}
                      onPointerCancel={endSeek}
                      onTouchStart={beginSeek}
                      onTouchEnd={endSeek}
                      onInput={onSeek}
                      onChange={onSeek}
                      onKeyUp={commitSeekDebounced}
                      onBlur={endSeek}
                    />
                  </div>

                  <div className="transport-row">
                    <div className="transport-group">
                      <button
                        type="button"
                        className="icon-button"
                        onClick={queuePrev}
                        disabled={queueCursor <= 0}
                        title="上一条（键盘 ↑ / K）"
                        aria-label="上一条"
                      >
                        <Icon name="chevron-left" size={19} />
                      </button>
                      <button
                        type="button"
                        className="icon-button skip-button"
                        onClick={() => seekBy(-10)}
                        title="快退 10 秒"
                        aria-label="快退 10 秒"
                      >
                        <Icon name="rewind" size={17} />
                      </button>
                      <button
                        type="button"
                        className="play-button"
                        onClick={togglePlay}
                        title={playback?.paused === false ? '暂停' : '播放'}
                        aria-label={playback?.paused === false ? '暂停' : '播放'}
                      >
                        <Icon
                          name={playback?.paused === false ? 'pause' : 'play'}
                          size={playback?.paused === false ? 18 : 20}
                        />
                      </button>
                      <button
                        type="button"
                        className="icon-button skip-button"
                        onClick={() => seekBy(10)}
                        title="快进 10 秒"
                        aria-label="快进 10 秒"
                      >
                        <Icon name="forward" size={17} />
                      </button>
                      <button
                        type="button"
                        className="icon-button"
                        onClick={() => queueNext()}
                        disabled={queueCursor < 0 || queueCursor + 1 >= queue.length}
                        title="下一条（键盘 ↓ / J）"
                        aria-label="下一条"
                      >
                        <Icon name="chevron-right" size={19} />
                      </button>
                    </div>

                    <span className="timecode">
                      {formatTime(positionMs / 1000)}
                      <span>/</span>
                      {formatTime(duration)}
                    </span>

                    <div className="transport-group end">
                      <button
                        type="button"
                        className={`icon-button follow-button${following ? ' following' : ''}`}
                        onClick={followRoom}
                        disabled={following || roomState !== 'connected' || !localPlaybackEnabled || !currentItem}
                        title={following ? '正在校准时钟…' : '校准时钟并跟上房间进度'}
                        aria-label={following ? '正在校准时钟' : '跟上房间进度'}
                      >
                        <Icon name="refresh" size={17} />
                      </button>
                      <span className={`sync-state ${syncStatus.tone}`} title={`${syncStatus.detail}：${localPlaybackLabel(playbackState)}`}>
                        <span className={`sync-dot ${syncStatus.tone}`} />
                        {syncStatus.label}
                      </span>
                      <button
                        type="button"
                        className={`icon-button favorite-icon${favoriteActive ? ' active' : ''}`}
                        onClick={favoriteCurrentItem}
                        disabled={!currentItem}
                        title={favoriteActive ? '取消收藏' : '收藏这个视频'}
                        aria-label={favoriteActive ? '取消收藏' : '收藏这个视频'}
                        aria-pressed={favoriteActive}
                      >
                        <Icon name="star" size={17} fill={favoriteActive ? 'currentColor' : 'none'} />
                      </button>
                      <button
                        type="button"
                        className={`icon-button explore-next-button${exploreNextBusy ? ' active' : ''}`}
                        onClick={requestExploreNext}
                        disabled={!agentConnected || !currentItem || exploreNextBusy || queue.length >= MAX_QUEUE_ITEMS}
                        title={exploreNextBusy
                          ? '正在找探索内容…'
                          : `把 ${RECOMMEND_EXPLORE_NEXT_LIMIT} 条探索视频排到下一条，不打断当前播放`}
                        aria-label={`探索入列：把 ${RECOMMEND_EXPLORE_NEXT_LIMIT} 条探索视频排到下一条`}
                        aria-busy={exploreNextBusy}
                      >
                        <Icon name="sparkles" size={17} />
                      </button>
                      <button
                        type="button"
                        className="icon-button"
                        onClick={toggleMute}
                        disabled={!localPlaybackEnabled}
                        title={isMuted ? '开启声音' : '静音'}
                        aria-label={isMuted ? '开启声音' : '静音'}
                      >
                        <Icon name={isMuted ? 'volume-x' : 'volume-2'} size={18} />
                      </button>
                      <div className="menu-anchor" ref={moreMenuRef}>
                        <button
                          type="button"
                          className={`icon-button${moreOpen ? ' active' : ''}`}
                          onClick={() => setMoreOpen(open => !open)}
                          title="更多操作"
                          aria-label="更多操作"
                          aria-haspopup="menu"
                          aria-expanded={moreOpen}
                        >
                          <Icon name="more-horizontal" size={18} />
                        </button>
                        {moreOpen ? (
                          <div className="menu-popover more-popover" role="menu" aria-label="更多播放操作">
                            <div className="menu-group">
                              <span className="menu-label">画质</span>
                              <button
                                type="button"
                                role="menuitemradio"
                                aria-checked={qualityPref === 'auto'}
                                className={`menu-item${qualityPref === 'auto' ? ' active' : ''}`}
                                onClick={() => chooseQuality('auto')}
                              >
                                <span>自动 · 最高清晰度</span>
                                {qualityPref === 'auto' ? <Icon name="check" size={15} /> : null}
                              </button>
                              <button
                                type="button"
                                role="menuitemradio"
                                aria-checked={qualityPref === 'data'}
                                className={`menu-item${qualityPref === 'data' ? ' active' : ''}`}
                                onClick={() => chooseQuality('data')}
                              >
                                <span>省流量 · 流畅</span>
                                {qualityPref === 'data' ? <Icon name="check" size={15} /> : null}
                              </button>
                            </div>
                            <div className="menu-group">
                              <button
                                type="button"
                                role="menuitem"
                                className="menu-item"
                                onClick={() => {
                                  setMoreOpen(false);
                                  setBulkOpen(true);
                                }}
                              >
                                <Icon name="film" size={15} />
                                <span>批量加入链接</span>
                              </button>
                            </div>
                            <div className="menu-group">
                              <button
                                type="button"
                                role="menuitem"
                                className="menu-item"
                                onClick={() => setDebugVisible(value => !value)}
                              >
                                <Icon name="activity" size={15} />
                                <span>{debugVisible ? '隐藏播放信息' : '显示播放信息'}</span>
                              </button>
                            </div>
                          </div>
                        ) : null}
                      </div>
                      <button
                        type="button"
                        className="icon-button"
                        onClick={toggleFullscreen}
                        title={isFullscreen || theater ? '退出全屏（Esc）' : '全屏播放'}
                        aria-label={isFullscreen || theater ? '退出全屏' : '全屏播放'}
                      >
                        <Icon name={isFullscreen || theater ? 'minimize' : 'maximize'} size={18} />
                      </button>
                    </div>
                  </div>
                </div>
              </div>

              <div className="queue-block">
                <div className="queue-head">
                  <span className="queue-title">
                    队列
                    <span className="mono">{queue.length ? `${queueCursor + 1}/${queue.length}` : '0/0'}</span>
                  </span>
                  <div className="queue-actions">
                    <button
                      type="button"
                      className="text-button queue-recommend"
                      onClick={() => setBulkOpen(true)}
                      title="批量粘贴视频链接加入队列"
                    >
                      <Icon name="film" size={14} />
                      批量加入
                    </button>
                    <button type="button" className="text-button queue-manage-action" onClick={() => setQueueManaging(value => !value)} aria-expanded={queueManaging}>
                      {queueManaging ? '完成管理' : '管理队列'}
                    </button>
                  </div>
                </div>
                {queueManaging ? (
                  <div className="queue-manager">
                    <div className="queue-manager-toolbar">
                      <span className="meta">{isSoloRoom ? '修改会应用到本房间队列' : '修改会同步到房间所有设备'}</span>
                      <button type="button" className="text-button" disabled={queueCursor <= 0} onClick={() => manageQueue('clear-played')}>清理前面的条目</button>
                      <button type="button" className="text-button" disabled={queueCursor >= queue.length - 1} onClick={() => manageQueue('clear-pending')}>清空待播</button>
                    </div>
                    <ol className="queue-manager-list">
                      {queue.map((item, index) => (
                        <li key={item.id} className={`queue-manager-row${index === queueCursor ? ' active' : ''}`}>
                          <button type="button" className="queue-manager-title" onClick={() => queueJump(index)} title={item.text || item.id}>
                            <span className="mono">{index + 1}</span>
                            <span>@{item.handle || item.id}<small>{index === queueCursor ? '当前播放' : item.text || item.id}</small></span>
                          </button>
                          <div className="queue-manager-buttons">
                            <button
                              type="button"
                              className={`text-button favorite-toggle${favoriteIds.has(item.id) ? ' active' : ''}`}
                              onClick={() => toggleFavoriteItem(item)}
                              aria-pressed={favoriteIds.has(item.id)}
                              title={favoriteIds.has(item.id) ? '取消收藏' : '收藏这条视频'}
                            >
                              <Icon name="star" size={13} fill={favoriteIds.has(item.id) ? 'currentColor' : 'none'} />
                              {favoriteIds.has(item.id) ? '已收藏' : '收藏'}
                            </button>
                            <button type="button" className="text-button" disabled={index === queueCursor || index === queueCursor + 1} onClick={() => manageQueue('next', item.id)}>设为下一条</button>
                            <button type="button" className="text-button" disabled={index === 0} onClick={() => manageQueue('up', item.id)} aria-label={`上移第 ${index + 1} 条`}>上移</button>
                            <button type="button" className="text-button" disabled={index === queue.length - 1} onClick={() => manageQueue('down', item.id)} aria-label={`下移第 ${index + 1} 条`}>下移</button>
                            <button type="button" className="text-button queue-remove" onClick={() => manageQueue('remove', item.id)} aria-label={`删除第 ${index + 1} 条`}>删除</button>
                          </div>
                        </li>
                      ))}
                    </ol>
                  </div>
                ) : null}
                {queue.length > 0 ? (
                  <div className="queue-strip">
                    {queue.map((item, index) => (
                      <button
                        type="button"
                        key={item.id}
                        className={`queue-chip ${index === queueCursor ? 'active' : ''}`}
                        onClick={() => queueJump(index)}
                        title={`载入收藏（暂停等待播放）：${item.text || item.id}`}
                        aria-label={`载入收藏 @${item.handle || item.id}`}
                      >
                        <span className="queue-index">{String(index + 1).padStart(2, '0')}</span>
                        <span className="queue-handle">@{item.handle || item.id}</span>
                      </button>
                    ))}
                  </div>
                ) : null}
              </div>

              {topics.length ? (
                <div className="queue-topics">
                  <span className="queue-title">关键词</span>
                  <div className="topic-chips">
                    {topics.map((topic) => (
                      <span key={topic} className="topic-chip">
                        <button
                          type="button"
                          className="topic-search"
                          onClick={() => searchTopic(topic)}
                          disabled={!agentConnected || searchBusy}
                          title={`搜索“${topic}”并把结果加入队列`}
                        >
                          <Icon name="search" size={13} />
                          {topic}
                        </button>
                      </span>
                    ))}
                  </div>
                </div>
              ) : null}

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

              <article className="now-playing">
                <div className="now-head">
                  <strong>@{currentItem.handle || 'unknown'}</strong>
                  <span className="meta">
                    {currentItem.variants.length} 档清晰度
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
                  <p>{currentItem.text}</p>
                ) : (
                  <p className="muted">这条视频没有文字内容</p>
                )}
              </article>
            </>
          ) : (
            <div className="screen-empty">
              <span className="empty-icon"><Icon name="film" size={22} /></span>
              <p className="empty-lead">
                {role === 'host'
                  ? '还没有视频，粘贴一条 X 链接就能开始。'
                  : agentConnected
                    ? '等待电脑端载入视频。'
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
                <a className="btn secondary" href="/">查看我的房间</a>
              )}
            </div>
          )}
        </section>

        <aside className={`side${drawerOpen ? ' drawer-open' : ''}`}>
          <div className="side-tabs" role="tablist" aria-label="房间工具">
            <div className="side-tab-list">
              <button
                type="button"
                role="tab"
                aria-selected={sideTab === 'discover'}
                className={`side-tab${sideTab === 'discover' ? ' active' : ''}`}
                onClick={() => openSideTab('discover')}
              >
                <Icon name="search" size={15} />
                发现
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={sideTab === 'favorites'}
                className={`side-tab${sideTab === 'favorites' ? ' active' : ''}`}
                onClick={() => openSideTab('favorites')}
              >
                <Icon name="star" size={15} />
                收藏
                {favorites.length ? <span className="side-tab-count">{favorites.length}</span> : null}
              </button>
              {role === 'host' ? (
                <button
                  type="button"
                  role="tab"
                  aria-selected={sideTab === 'parse'}
                  className={`side-tab${sideTab === 'parse' ? ' active' : ''}`}
                  onClick={() => openSideTab('parse')}
                >
                  <Icon name="monitor" size={15} />
                  解析台
                </button>
              ) : null}
              <button
                type="button"
                role="tab"
                aria-selected={sideTab === 'chat'}
                className={`side-tab${sideTab === 'chat' ? ' active' : ''}`}
                onClick={() => openSideTab('chat')}
              >
                <Icon name="message" size={15} />
                聊天
                {chat.length ? <span className="side-tab-count">{chat.length}</span> : null}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={sideTab === 'settings'}
                className={`side-tab side-tab-settings${sideTab === 'settings' ? ' active' : ''}`}
                onClick={() => openSideTab('settings')}
                title="设置与高级选项"
              >
                <Icon name="settings" size={15} />
                设置
              </button>
            </div>
            <button
              type="button"
              className="icon-button side-close"
              onClick={() => setDrawerOpen(false)}
              title="收起面板"
              aria-label="收起面板"
            >
              <Icon name="x" size={16} />
            </button>
          </div>

          {requestFeedback ? <div className="request-feedback" role="status">
            <span>{requestFeedback.message}</span>
            {requestFeedback.retry ? <button type="button" className="request-retry" onClick={retryDiscovery}>重试</button> : null}
          </div> : null}
          <section className="panel" aria-labelledby="discover-title" hidden={sideTab !== 'discover'}>
            <div className="panel-head">
              <h2 id="discover-title">发现</h2>
              <span className="meta">{isPublicRoom ? '公开房间' : '经电脑端搜索'}</span>
            </div>
            <form
              className="form-stack"
              onSubmit={(event) => {
                event.preventDefault();
                requestSearch({
                  query: searchQuery,
                  autoPlay: !currentItemRef.current,
                  insertAfterId: currentItemRef.current?.id || '',
                });
              }}
            >
              <label className="field">
                <span>关键词</span>
                <input
                  className="input"
                  value={searchQuery}
                  onChange={(event) => setSearchQuery(event.target.value)}
                  placeholder="例如 猫、街舞、宇宙"
                  maxLength={MAX_SEARCH_QUERY}
                  autoComplete="off"
                  spellCheck={false}
                />
              </label>
              <div className="button-row">
                <button
                  className="btn primary"
                  type="submit"
                  disabled={!agentConnected || searchBusy || !searchQuery.trim()}
                >
                  <Icon name="search" size={16} />
                  {searchBusy ? '正在搜索' : '搜索视频'}
                </button>
                <button
                  className="btn secondary"
                  type="button"
                  onClick={randomSearch}
                  disabled={!agentConnected || searchBusy}
                  title="随机挑一个话题，从 x.com 搜视频并插到当前视频后面"
                >
                  <Icon name="shuffle" size={16} />
                  随便看看
                </button>
              </div>
            </form>
            <div className="topic-block">
              <div className="topic-head">
                <span className="meta">关键词按钮</span>
                <button
                  type="button"
                  className="text-button"
                  onClick={() => setTopicsEditing((value) => !value)}
                  aria-pressed={topicsEditing}
                >
                  {topicsEditing ? '完成' : '编辑'}
                </button>
              </div>
              {topics.length ? (
                <div className="topic-chips">
                  {topics.map((topic) => (
                    <span key={topic} className="topic-chip">
                      <button
                        type="button"
                        className="topic-search"
                        onClick={() => searchTopic(topic)}
                        disabled={!agentConnected || searchBusy}
                        title={`搜索“${topic}”并把结果加入队列`}
                      >
                        <Icon name="search" size={13} />
                        {topic}
                      </button>
                      {topicsEditing ? (
                        <button
                          type="button"
                          className="topic-remove"
                          onClick={() => removeTopicPreset(topic)}
                          aria-label={`删除关键词 ${topic}`}
                        >
                          <Icon name="x" size={12} />
                        </button>
                      ) : null}
                    </span>
                  ))}
                </div>
              ) : (
                <p className="panel-note">
                  还没有关键词按钮。点“编辑”添加，之后点一下就会自动搜索并把结果加到队列。
                </p>
              )}
              {topicsEditing ? (
                <form
                  className="topic-form"
                  onSubmit={(event) => {
                    event.preventDefault();
                    addTopicPreset();
                  }}
                >
                  <input
                    className="input"
                    value={topicDraft}
                    onChange={(event) => setTopicDraft(event.target.value)}
                    placeholder="添加关键词，例如 猫"
                    maxLength={TOPIC_MAX_LENGTH}
                    autoComplete="off"
                    spellCheck={false}
                  />
                  <button className="btn secondary" type="submit" disabled={!topicDraft.trim()}>
                    添加
                  </button>
                </form>
              ) : null}
            </div>
            <RecommendationPanel
              state={recommendation}
              agentConnected={agentConnected}
              currentId={currentItem?.id || ''}
              queueIds={new Set(queue.map(item => item.id))}
              onRefresh={(mode) => requestRecommendation({ origin: 'manual', mode })}
              onAccept={(item, placement) => recommendCandidateAction(item, 'accept', placement)}
              onAcceptAll={acceptAllCandidates}
              onReject={(item) => recommendCandidateAction(item, 'reject')}
              onToggleAuto={toggleAutoRefill}
            />
            <p className="panel-note">
              搜索和随机推荐都在电脑端已登录的 x.com 里完成，服务器只转发加密结果。
              结果优先排到当前视频后面，不打断播放；没有当前视频时从第一条开始。
              关键词按钮属于当前账号，点一下就把结果加到队列；所有房间通用。
            </p>
          </section>

          <section className="panel favorites-panel" aria-labelledby="favorites-title" hidden={sideTab !== 'favorites'}>
            <div className="panel-head">
              <h2 id="favorites-title">收藏</h2>
              <span className="meta">{favorites.length} 条 · 本账号</span>
            </div>
            {favorites.length ? (
              <>
                <div className="favorites-toolbar">
                  <button
                    type="button"
                    className="btn primary"
                    onClick={() => useFavoritesAsQueue()}
                    title="用收藏替换房间队列，并从最新收藏开始"
                  >
                    <Icon name="star" size={15} />
                    用收藏当队列
                  </button>
                </div>
                <ol className="recommend-list favorites-list">
                  {favorites.map((item) => {
                    const inQueue = queue.some(entry => entry.id === item.id);
                    const active = currentItem?.id === item.id;
                    return (
                      <li key={item.id} className={`recommend-card${active ? ' active' : ''}`}>
                        <button
                          type="button"
                          className="recommend-poster"
                          onClick={() => playFavorite(item)}
                          title={`播放 @${item.handle || item.id}`}
                        >
                          {item.poster ? (
                            <img src={item.poster} alt="" loading="lazy" referrerPolicy="no-referrer" />
                          ) : (
                            <span className="recommend-poster-fallback"><Icon name="film" size={18} /></span>
                          )}
                        </button>
                        <div className="recommend-body">
                          <span className="recommend-source">{active ? '正在播放' : '收藏'}</span>
                          <span className="recommend-title" title={item.text || item.id}>
                            @{item.handle || item.id}
                          </span>
                          {item.text ? <small className="recommend-text">{item.text}</small> : null}
                          <div className="recommend-buttons">
                            <button
                              type="button"
                              className="text-button"
                              onClick={() => playFavorite(item)}
                              title="载入这条收藏并暂停，不会自动播放"
                            >
                              播放
                            </button>
                            <button
                              type="button"
                              className="text-button"
                              onClick={() => queueFavorite(item)}
                              disabled={inQueue}
                              title="加到这个房间队列的末尾"
                            >
                              {inQueue ? '已在队列' : '入队'}
                            </button>
                            <button
                              type="button"
                              className="text-button queue-remove"
                              onClick={() => dropFavorite(item.id)}
                              aria-label={`移除收藏 @${item.handle || item.id}`}
                            >
                              移除
                            </button>
                          </div>
                        </div>
                      </li>
                    );
                  })}
                </ol>
              </>
            ) : (
              <div className="panel-empty">
                <p className="panel-note">播放视频时点播放器里的收藏，就会出现在这里，所有设备通用。</p>
                <button type="button" className="btn secondary" onClick={() => openSideTab('discover')}>
                  去发现视频
                </button>
              </div>
            )}
            {favorites.length ? (
              <p className="panel-note">
                “用收藏当队列”会用收藏列表替换房间队列，并加密同步给房间里的其他设备。
              </p>
            ) : null}
          </section>

          <section className="panel settings-panel" aria-labelledby="settings-title" hidden={sideTab !== 'settings'}>
            <div className="panel-head">
              <h2 id="settings-title">设置</h2>
              <span className="meta">本房间</span>
            </div>
            <details className="settings-group" open>
              <summary>
                高级 · 资料同步
                <span className={`library-badge ${libraryState}`}>{libraryStateLabel()}</span>
              </summary>
              <p className="panel-note">
                收藏和关键词按钮属于当前账号，加密保存在云端，所有房间、所有设备通用。
                为了换设备免手动解锁，使用的是内置固定密钥；它只能防止直接翻看数据库，
                不能防住拿到本站代码的人。
              </p>

            {libraryState === 'ready' ? (
              <>
                <div className="library-synced">
                  <span className="meta">
                    {librarySyncedLabel() ? `上次同步 ${librarySyncedLabel()}` : '等待第一次同步'}
                  </span>
                  <button type="button" className="text-button" onClick={syncLibraryNow} disabled={libraryBusy}>
                    <Icon name="refresh" size={14} />
                    立即同步
                  </button>
                </div>
                {libraryError ? <p className="error" role="alert">{libraryError}</p> : null}
              </>
            ) : (
              <>
                {libraryState === 'syncing' || libraryState === 'idle' ? (
                  <p className="panel-note">正在从云端读取收藏和关键词…</p>
                ) : null}
                {libraryError ? <p className="error" role="alert">{libraryError}</p> : null}
                {libraryState === 'error' ? (
                  <div className="library-actions">
                    <button type="button" className="btn secondary" onClick={syncLibraryNow} disabled={libraryBusy}>
                      <Icon name="refresh" size={15} />
                      重试
                    </button>
                  </div>
                ) : null}
              </>
            )}
            </details>
          </section>

          <section className="panel" aria-labelledby="parse-title" hidden={role !== 'host' || sideTab !== 'parse'}>
            <div className="panel-head">
              <h2 id="parse-title">{role === 'host' ? '解析台' : '载入视频'}</h2>
              <span className="agent-state">
                <span className={`status-dot ${agentConnected ? 'on' : 'off'}`} />
                {agentConnected ? '在线' : '离线'}
              </span>
            </div>

            {role === 'host' ? (
              <>
                <label className="local-playback-option">
                  <input type="checkbox" checked={hostPlayback} onChange={event => changeHostPlayback(event.target.checked)} />
                  <span><strong>本机播放视频</strong><small>{isSoloRoom ? '关闭后仅解析视频，不影响其他设备' : '关闭后仅解析和同步，不影响其他设备'}</small></span>
                </label>
                {agentConnected ? (
                  <div className="status-row">
                    <span className="status-dot on" />
                    电脑端已接管
                  </div>
                ) : (
                  <p className="panel-note">
                    电脑端扩展还没有连上这个房间。请在主页用「电脑」账号配对并保持在线，
                    密钥交付后几秒内会自动接管。
                  </p>
                )}
                <p className="panel-note">
                  解析端由主页统一管理，房间页不用再配对扩展。
                </p>
              </>
            ) : (
              <p className="panel-note">
                这台设备不需要安装扩展。粘贴链接后，由房间里的电脑端解析，
                {isSoloRoom ? '结果会加密传回本房间。' : '结果会加密同步给所有人。'}
              </p>
            )}

            {!user.isComputer && ownerToken && computerDelivery && computerDelivery !== 'ready' ? (
              <p className="panel-note">
                {computerDelivery === 'delivering'
                  ? '正在把房间密钥交给电脑端…'
                  : `电脑端尚未取得本房间密钥：${computerDelivery}`}
              </p>
            ) : null}

            <form className="form-stack" onSubmit={resolveTweet}>
              <label className="field">
                <span>X 视频链接</span>
                <input
                  className="input"
                  value={tweetId}
                  onChange={(event) => setTweetId(event.target.value)}
                  placeholder="https://x.com/Tessatosx/status/2121133119130751111/video/1"
                  autoComplete="off"
                  spellCheck={false}
                />
              </label>
              <button className="btn primary block" type="submit" disabled={!agentConnected}>
                解析并载入
              </button>
            </form>

            {!agentConnected ? (
              <p className="panel-note">电脑端不在线，链接暂时无法解析。</p>
            ) : null}
          </section>

          {ownerToken ? (
            <section className="panel manage-panel" aria-labelledby="manage-title" hidden={sideTab !== 'settings'}>
              <div className="panel-head">
                <h2 id="manage-title">房间管理</h2>
                <span className="meta">房主</span>
              </div>
              {isPublicRoom ? (
                <form className="form-stack manage-form" onSubmit={renameRoom}>
                  <label className="field">
                    <span>公开名称</span>
                    <input
                      className="input"
                      value={manageName}
                      onChange={(event) => setManageName(event.target.value)}
                      maxLength={40}
                      autoComplete="off"
                    />
                  </label>
                  <button
                    className="btn secondary block"
                    type="submit"
                    disabled={
                      manageBusy
                      || !manageName.trim()
                      || manageName.trim() === (roomInfo?.name || '')
                    }
                  >
                    保存名称
                  </button>
                </form>
              ) : (
                <p className="panel-note">
                  私人房间不出现在主页。房主可以在这里销毁房间。
                </p>
              )}
              {manageError ? <p className="error" role="alert">{manageError}</p> : null}
              {confirmDestroy ? (
                <div className="manage-danger" role="alert">
                  <p>
                    销毁后所有设备会立即离开，房间号、邀请链接和密钥都会失效，
                    无法恢复。
                  </p>
                  <div className="button-row">
                    <button
                      className="btn danger"
                      type="button"
                      onClick={destroyRoom}
                      disabled={manageBusy}
                    >
                      {manageBusy ? '正在销毁' : '确认销毁'}
                    </button>
                    <button
                      className="btn secondary"
                      type="button"
                      onClick={() => setConfirmDestroy(false)}
                      disabled={manageBusy}
                    >
                      取消
                    </button>
                  </div>
                </div>
              ) : (
                <button
                  className="btn danger block"
                  type="button"
                  onClick={() => setConfirmDestroy(true)}
                >
                  <Icon name="trash" size={15} />
                  销毁房间
                </button>
              )}
            </section>
          ) : null}

          <section className="panel chat-panel" aria-labelledby="chat-title" hidden={sideTab !== 'chat'}>
            <div className="panel-head">
              <h2 id="chat-title">聊天</h2>
              <span className="meta">{chat.length ? `${chat.length} 条` : '加密'}</span>
            </div>
            <div className="chat-list" ref={chatListRef}>
              {chat.length === 0 ? <p className="panel-note">还没有消息</p> : null}
              {chat.map((message) => (
                <div
                  className={`chat-row${message.senderId === clientIdRef.current ? ' own' : ''}`}
                  key={message.key}
                >
                  <div className="chat-meta">
                    <strong>{senderName(message.senderId)}</strong>
                    <time>{formatClock(message.at)}</time>
                  </div>
                  <p>{message.text}</p>
                </div>
              ))}
            </div>
            <form className="chat-form" onSubmit={sendChat}>
              <input
                className="input"
                value={chatInput}
                onChange={(event) => setChatInput(event.target.value)}
                placeholder="发送消息"
                maxLength={500}
              />
              <button className="icon-button" type="submit" aria-label="发送" title="发送">
                <Icon name="send" size={16} />
              </button>
            </form>
          </section>

          <details className="room-info" hidden={sideTab !== 'settings'}>
            <summary>房间信息</summary>
            <div className="info-grid">
              <div><dt>房间</dt><dd>{roomId}</dd></div>
              <div><dt>可见性</dt><dd>{isPublicRoom ? '公开' : '私人'}</dd></div>
              <div><dt>加密</dt><dd>AES-256-GCM</dd></div>
              <div><dt>解密失败</dt><dd>{decryptFailures}</dd></div>
              <div><dt>密文</dt><dd>{envelopes.length}</dd></div>
            </div>
            <p className="panel-note">
              服务器只能看到房间号、发送者、序号和密文长度。视频链接、聊天和播放状态都在密文里。
            </p>
            {isPublicRoom ? (
              <p className="panel-note">
                这是公开房间{roomInfo?.name ? `「${roomInfo.name}」` : ''}：密钥由房间号推导，
                主页上的人不用密码就能加入。服务器仍只转发密文，但内容不保密。
              </p>
            ) : null}
            <div className="envelope-list">
              {envelopes.slice(-6).reverse().map((envelope) => (
                <div className="envelope" key={`${envelope.senderId}:${envelope.seq ?? envelope.clientSeq}`}>
                  <span>#{envelope.seq ?? '—'}</span>
                  <span>{String(envelope.senderId).slice(0, 10)}</span>
                  <span>{envelope.ciphertext?.length || 0} B</span>
                </div>
              ))}
            </div>
            <p className="fineprint">
              服务器 <code>{SERVER_URL}</code><br />
              电脑端代理 <code>{AGENT_URL}</code>
            </p>
          </details>
        </aside>

        {drawerOpen ? (
          <button
            type="button"
            className="drawer-scrim"
            aria-label="收起面板"
            onClick={() => setDrawerOpen(false)}
          />
        ) : null}
      </main>

      {!isFullscreen && !theater ? (
      <nav className="mobile-tabbar" aria-label="房间工具">
        <button
          type="button"
          className={`mobile-tab${sideTab === 'discover' && drawerOpen ? ' active' : ''}`}
          onClick={() => openSideTab('discover')}
          aria-expanded={drawerOpen && sideTab === 'discover'}
        >
          <Icon name="search" size={19} />
          <span>发现</span>
        </button>
        <button
          type="button"
          className={`mobile-tab${sideTab === 'favorites' && drawerOpen ? ' active' : ''}`}
          onClick={() => openSideTab('favorites')}
          aria-expanded={drawerOpen && sideTab === 'favorites'}
        >
          <Icon name="star" size={19} />
          <span>收藏{favorites.length ? ` · ${favorites.length}` : ''}</span>
        </button>
        {role === 'host' ? (
          <button
            type="button"
            className={`mobile-tab${sideTab === 'parse' && drawerOpen ? ' active' : ''}`}
            onClick={() => openSideTab('parse')}
            aria-expanded={drawerOpen && sideTab === 'parse'}
          >
            <Icon name="monitor" size={19} />
            <span>解析台</span>
          </button>
        ) : null}
        <button
          type="button"
          className={`mobile-tab${sideTab === 'chat' && drawerOpen ? ' active' : ''}`}
          onClick={() => openSideTab('chat')}
          aria-expanded={drawerOpen && sideTab === 'chat'}
        >
          <Icon name="message" size={19} />
          <span>聊天{chat.length ? ` · ${chat.length}` : ''}</span>
        </button>
        <button
          type="button"
          className={`mobile-tab${sideTab === 'settings' && drawerOpen ? ' active' : ''}`}
          onClick={() => openSideTab('settings')}
          aria-expanded={drawerOpen && sideTab === 'settings'}
        >
          <Icon name="settings" size={19} />
          <span>设置</span>
        </button>
      </nav>
      ) : null}

      {bulkOpen ? (
        <RoomDialog title="批量加入队列" onClose={() => { if (!bulkBusy) setBulkOpen(false); }}>
          <section>
            <div className="panel-head">
              <h2 id="bulk-title">批量加入队列</h2>
              <button
                type="button"
                className="icon-button"
                disabled={bulkBusy}
                onClick={() => setBulkOpen(false)}
                aria-label="关闭"
              >
                <Icon name="x" size={16} />
              </button>
            </div>
            <label className="field">
              <span>每行一条 X 链接，最多 {MAX_FEED_BATCH} 条</span>
              <textarea
                data-initial-focus
                className="input bulk-input"
                rows={4}
                value={bulkLinks}
                disabled={bulkBusy}
                onChange={(event) => { setDialogError(''); setBulkLinks(event.target.value); }}
                placeholder={'https://x.com/...\nhttps://x.com/...'}
                spellCheck={false}
              />
            </label>
            {agentConnected ? null : (
              <p className="panel-note">解析端离线，链接暂时无法解析；队列里已有的视频仍可播放。</p>
            )}
            {dialogError ? <p className="error" role="alert">{dialogError}</p> : null}
            <div className="bulk-actions">
              <button type="button" className="btn secondary" disabled={bulkBusy} onClick={() => setBulkOpen(false)}>
                取消
              </button>
              <button
                type="button"
                className="btn primary"
                onClick={addLinksToQueue}
                disabled={bulkBusy || !agentConnected || !bulkLinks.trim()}
              >
                {bulkBusy ? '正在发送…' : '解析并加入'}
              </button>
            </div>
          </section>
        </RoomDialog>
      ) : null}
      {confirmation ? <RoomDialog title={confirmation.title} onClose={() => { if (!confirmBusy) setConfirmation(null); }}>
        <h2>{confirmation.title}</h2>
        <p>{confirmation.message}</p>
        {dialogError ? <p className="error" role="alert">{dialogError}</p> : null}
        <p className="panel-note">确认前不会更改队列。若队列已变化，本次操作会取消。</p>
        <div className="bulk-actions">
          <button type="button" data-initial-focus className="btn secondary" disabled={confirmBusy} onClick={() => setConfirmation(null)}>取消</button>
          <button type="button" className="btn danger" disabled={confirmBusy} onClick={confirmQueueAction}>{confirmBusy ? '正在发送…' : '确认操作'}</button>
        </div>
      </RoomDialog> : null}

      {toastMessage && !isFullscreen && !theater ? <FloatingToast message={toastMessage} /> : null}
    </div>
  );
}

function FloatingToast({ message, busy = false, onDismiss }) {
  return (
    <div className={`floating-toast${busy ? ' is-busy' : ''}`} role="status" aria-live="polite">
      {busy ? <span className="toast-spinner" aria-hidden="true" /> : <span className="toast-indicator" aria-hidden="true">✓</span>}
      <span>{message}</span>
      {onDismiss ? <button type="button" className="toast-dismiss" onClick={onDismiss} aria-label="关闭提示">×</button> : null}
    </div>
  );
}

export default function App() {
  const [account, setAccount] = useState(() => currentAccount());
  const [checking, setChecking] = useState(() => Boolean(currentAccount()?.token));

  useEffect(() => {
    const stored = currentAccount();
    if (!stored) return undefined;
    let alive = true;
    verifyAccount(SERVER_URL, stored.token).then((verified) => {
      if (!alive) return;
      if (verified === null) {
        clearAccount();
        setAccount(null);
      } else if (verified) {
        saveAccount(verified);
        setAccount(verified);
      }
      setChecking(false);
    });
    return () => {
      alive = false;
    };
  }, []);

  function logout() {
    clearAccount();
    setAccount(null);
  }

  function handleLogin(next) {
    // Home reads this once its room list arrives and reopens the latest room.
    sessionStorage.setItem('wt:resumeOnce', '1');
    setAccount(next);
  }

  if (checking) {
    return (
      <div className="gate">
        <main className="gate-main">
          <p className="panel-note">正在恢复登录…</p>
        </main>
      </div>
    );
  }
  if (!account) return <LoginScreen onLogin={handleLogin} />;

  const roomId = roomIdFromPath();
  if (!roomId) return <Home account={account} onLogout={logout} />;
  return <Room roomId={roomId} account={account} onLogout={logout} />;
}
