import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  BloomFilter,
  MAX_FEED_BATCH,
  MSG,
  ROOM_CAPACITY,
  cleanFollow,
  cleanFollowFeed,
  mergeFollowFeed,
  normalizeHandle,
  publicRoomKey,
  randomId,
} from '@wt/shared';
import {
  extractTweetIds,
} from './room/sanitize.js';
import { usePrefetch, useWarmAhead } from './room/usePrefetch.js';
import { useSeek, createSeekRefs } from './room/useSeek.js';
import { useStageGesture } from './stage/useStageGesture.js';
import { useStageLayout } from './stage/useStageLayout.js';
import { useStageIdle } from './stage/useStageIdle.js';
import { useStageViewport } from './stage/useStageViewport.js';
import { useMediaQuery } from './stage/useMediaQuery.js';
import StageHud from './stage/StageHud.jsx';
import { useQueue } from './room/useQueue.js';
import { usePlaybackEngine } from './room/usePlaybackEngine.js';
import { useRecommendation } from './room/useRecommendation.js';
import { useDiscovery } from './room/useDiscovery.js';
import { useFollows } from './room/useFollows.js';
import { useRoomLifecycle } from './room/useRoomLifecycle.js';
import { useAdminRoom } from './room/useAdminRoom.js';
import { ROOM_MODE_LABEL } from './room/constants.js';
import { createValueStore } from './room/position-store.js';
import { createEnvelopeLog } from './room/envelope-log.js';
import { useEvent } from './room/useEvent.js';
import { dispatchRoomEvent } from './room/handlers.js';
import Player from './room/components/Player.jsx';
import AdminConsole from './room/components/AdminConsole.jsx';
import SideTabs from './room/components/SideTabs.jsx';
import MobileTabs from './room/components/MobileTabs.jsx';
import MembersMenu from './room/components/MembersMenu.jsx';
import QueuePanel, { TopicStrip } from './room/components/QueuePanel.jsx';
import DiscoveryPanel from './room/components/DiscoveryPanel.jsx';
import FavoritesPanel from './room/components/FavoritesPanel.jsx';
import SeenHistoryPanel from './room/components/SeenHistoryPanel.jsx';
import FollowsPanel from './room/components/FollowsPanel.jsx';
import ParsePanel from './room/components/ParsePanel.jsx';
import SettingsPanel from './room/components/SettingsPanel.jsx';
import ManagePanel from './room/components/ManagePanel.jsx';
import RoomInfoPanel from './room/components/RoomInfoPanel.jsx';
import ChatPanel from './room/components/ChatPanel.jsx';
import { useStatus } from './room/useStatus.js';
import { AGENT_URL, SERVER_URL } from './config.js';
import { formatRelativeTime, formatTime } from './utils/time.js';
import { createCipher } from './crypto.js';
import {
  deliverRoomKeyToComputer,
  getComputerKey,
} from './computer-key.js';
import { clearAccount, currentAccount, login, loginAdmin, saveAccount, verifyAccount } from './account.js';
import { Icon } from './icons.jsx';
import { RoomDialog } from './RoomDialog.jsx';
import { queueAdmission, confirmationStillValid } from './interaction.js';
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
  clearSeenHistory as wipeSeenHistory,
  loadSeenHistory,
  persistSeenHistory,
  recordSeenHistory,
} from './seen-history.js';
import {
  TOPIC_LIMIT,
  addTopic as appendTopic,
  cleanTopics,
  loadTopics,
  mergeTopics,
  normalizeTopic,
  persistTopics,
  removeTopic as dropTopic,
} from './topics.js';
import {
  cleanFollows,
  loadFollowFeedCache,
  loadFollows,
  mergeFollows,
  persistFollowFeedCache,
  persistFollows,
  removeFollow as withoutFollow,
} from './follows.js';
import {
  fetchLibrary,
  loadLibraryMeta,
  openLibrary,
  pushLibrary,
  saveLibraryMeta,
  sealLibrary,
} from './library-sync.js';
import { autoFeedKey, trimPlayed } from './queue.js';
import { cleanSeenKeys, loadUserSeen, mergeSeenKeys, persistUserSeen } from './seen.js';
import { roomPositionMs } from './playback-clock.js';
import { clockIsFresh, playbackCorrection, NOOP_DRIFT_MS, START_GRACE_MS } from './playback-sync.js';
import { READY_MS, createIntentClock, createRoomState, acceptIntent, eventFields, generationOf, eligiblePeers } from './room-sync.js';
import {
  peerPlaybackLabel,
  peerWatchInfo,
  localPlaybackLabel,
  localPlaybackState,
  roomStateInfo,
  syncStateInfo,
} from './sync-state.js';
import { useTheme } from './theme.js';
import './styles.css';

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

// Experimental shell: same room, same key, different presentation.
function stageIdFromPath() {
  const match = location.pathname.match(/^\/s\/([A-Z0-9]{6})\/?$/);
  return match ? match[1] : null;
}

// One of three stage skins per room, so the same room looks the same on every
// device without storing anything.
function stageAccent(roomId) {
  const names = ['ember', 'shore', 'canopy'];
  let hash = 0;
  for (let i = 0; i < roomId.length; i += 1) hash = (hash * 31 + roomId.charCodeAt(i)) | 0;
  return names[Math.abs(hash) % names.length];
}

// Cropping 16:9 to a phone screen throws away most of the frame, so the stage
// letterboxes by default and leaves cropping to a per-device switch.
function readStageFill() {
  try {
    return localStorage.getItem('wt:stage:fill') === 'cover' ? 'cover' : 'contain';
  } catch {
    return 'contain';
  }
}

// Desktop immersion hides the top bar and the panel column; the preference is
// per device and survives a reload.
function readStageImmersive() {
  try {
    return localStorage.getItem('wt:stage:immersive') === '1';
  } catch {
    return false;
  }
}

// The stage shell is the default for every room now. An explicit /s/ route
// always shows it, /r/ and plain entries follow the per-room preference, and
// the classic shell stays one menu tap away.
function readRoomShell(roomId, routeShell) {
  if (routeShell === 'stage' || routeShell === 'classic') return routeShell;
  // `?view=classic` lets any link (or a bookmark) ask for the old shell
  // explicitly without relying on this device's saved preference.
  try {
    const view = new URLSearchParams(location.search).get('view');
    if (view === 'classic' || view === 'stage') return view;
  } catch { /* Ignore malformed search. */ }
  try {
    const saved = localStorage.getItem(`wt:room-view:${roomId}`);
    if (saved === 'classic' || saved === 'stage') return saved;
  } catch { /* Storage may be blocked. */ }
  return 'stage';
}

function keyFromHash() {
  const raw = location.hash.startsWith('#') ? location.hash.slice(1) : '';
  return new URLSearchParams(raw).get('k') || '';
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
  const [publicRooms, setPublicRooms] = useState([]);
  const [publicError, setPublicError] = useState('');
  const [myRooms, setMyRooms] = useState([]);
  const [myRoomsError, setMyRoomsError] = useState('');
  const [myRoomsLoaded, setMyRoomsLoaded] = useState(false);
  const [listVersion, setListVersion] = useState(0);
  const [theme, toggleTheme] = useTheme();
  const user = account.user;
  const admin = useAdminRoom({ account });
  const {
    roomId, setRoomId, roomKey, setRoomKey, busy, error, mode, setMode,
    publicName, setPublicName, isPublic, createRoom, joinRoom, joinPublic,
    homeToast, setHomeToast,
  } = admin;

  // Both lists refresh together, and the timer stops while the tab is hidden:
  // a home tab left in the background should cost no D1 reads, and switching
  // back refreshes at once instead of waiting out the interval.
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
    async function refresh() {
      await Promise.all([loadPublicRooms(), user.isComputer ? null : loadMyRooms()]);
    }
    let timer = 0;
    const start = () => { timer ||= setInterval(refresh, 15_000); };
    const stop = () => { if (timer) { clearInterval(timer); timer = 0; } };
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') { stop(); return; }
      void refresh();
      start();
    };
    void refresh();
    if (document.visibilityState !== 'hidden') start();
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      alive = false;
      stop();
      document.removeEventListener('visibilitychange', onVisibility);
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
          <AdminConsole admin={admin} />
        ) : (
        <section className="entry-card" aria-labelledby="entry-card-title">
          <div className="entry-card-head">
            <h2 id="entry-card-title">进入放映</h2>
            <span className="meta">
              {isPublic ? '公开房间' : mode === 'solo' ? '私人房间' : '端到端加密'}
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
              <small>仅自己使用 · 剧场界面 · 电脑端提供视频队列</small>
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
              只有你能进入，直接以剧场界面打开，可在播放器的「更多」菜单切回经典界面；电脑端会自动接管视频队列。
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
              {myRooms.map((room) => {
                // Every room opens in the stage shell by default; a room only
                // goes back to the classic link once the user chose it.
                let preferStage = true;
                try { preferStage = localStorage.getItem(`wt:room-view:${room.roomId}`) !== 'classic'; } catch { /* Ignore. */ }
                const primaryHref = preferStage ? `/s/${room.roomId}` : `/r/${room.roomId}?view=classic`;
                const altHref = preferStage ? `/r/${room.roomId}?view=classic` : `/s/${room.roomId}`;
                return (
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
                    <div className="public-card-actions">
                      <a className="text-button" href={altHref}>
                        {preferStage ? '经典界面' : '手机剧场'}
                      </a>
                      <button type="button" className="btn primary" onClick={() => { location.href = primaryHref; }}>
                        继续观看
                      </button>
                    </div>
                  </article>
                );
              })}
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

function Room({ roomId, account, onLogout, shell = '' }) {
  const user = account.user;
  const [shellMode, setShellMode] = useState(() => readRoomShell(roomId, shell));
  const stage = shellMode === 'stage';
  const accent = stage ? stageAccent(roomId) : undefined;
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
  const { statusMessage: toastMessage, setStatus } = useStatus();
  const [decryptFailures, setDecryptFailures] = useState(0);
  const [theme, toggleTheme] = useTheme();

  const [chat, setChat] = useState([]);
  const [chatInput, setChatInput] = useState('');
  const [chatFailed, setChatFailed] = useState('');
  // The relay log can hold 500 envelopes; keeping it out of React state means a
  // message no longer copies that array or re-renders the room to show it.
  const envelopeLogRef = useRef(null);
  if (!envelopeLogRef.current) envelopeLogRef.current = createEnvelopeLog();

  const [variantIndex, setVariantIndex] = useState(0);
  // Mobile browsers block unmuted autoplay until the page has been touched.
  // We fall back to muted playback (picture immediately) and show a button
  // that turns sound on with the first real tap.
  const [mediaRetry, setMediaRetry] = useState(0);
  // Position lives outside React state: the video's own events write to this
  // store and only the player subtree subscribes, so the room's JSX tree is
  // not rebuilt on every tick.
  const positionStoreRef = useRef(null);
  if (!positionStoreRef.current) positionStoreRef.current = createValueStore(0);
  const setPositionMs = useCallback((ms) => positionStoreRef.current.set(ms), []);
  const [duration, setDuration] = useState(0);
  // Loading covers the gap before the browser has buffered enough to start a
  // new source; buffering covers a stall after playback began. Both share the
  // same overlay so a slow link never looks like a frozen player.
  const [debugVisible, setDebugVisible] = useState(
    () => new URLSearchParams(window.location.search).has('debug'),
  );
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
  const [moreOpen, setMoreOpen] = useState(false);
  // Narrow stage screens fold the account, theme and logout buttons into one
  // menu so the floating top capsule fits.
  const [stageMenuOpen, setStageMenuOpen] = useState(false);
  const [bulkOpen, setBulkOpen] = useState(false);
  const [bulkBusy, setBulkBusy] = useState(false);
  const [dialogError, setDialogError] = useState('');
  const [confirmation, setConfirmation] = useState(null);
  const [confirmBusy, setConfirmBusy] = useState(false);
  const actionBusyRef = useRef(false);
  const { queue, queueCursor, queueRef, queueCursorRef,
    autoFeedSuppressedItemRef, commitQueue: hookCommitQueue,
    setQueueCursor, nextItem } = useQueue();
  const [queueManaging, setQueueManaging] = useState(false);
  const [sideTab, setSideTab] = useState('discover');
  const [drawerOpen, setDrawerOpen] = useState(false);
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
  const [seenRevision, setSeenRevision] = useState(0);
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
  // Account library: favorites and keyword shortcuts sealed with the built-in
  // fixed key and stored as ciphertext per account, so every device reads the
  // same records without any unlock step.
  const [libraryMeta, setLibraryMeta] = useState(() => loadLibraryMeta(user.id));
  const [libraryState, setLibraryState] = useState('idle');
  const [libraryError, setLibraryError] = useState('');
  const [libraryBusy, setLibraryBusy] = useState(false);
  const librarySyncedRef = useRef({ favorites: '', topics: '', seen: '', follows: '', followfeed: '' });
  const libraryRunRef = useRef(0);
  const libraryBootRef = useRef('');
  // Item IDs the current session already auto-re-resolved once. A fresh AGENT_FETCH
  // for the same id would return the same dead post again, so the error panel must
  // win on the second failure.
  const reresolveRef = useRef(new Set());
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [theater, setTheater] = useState(false);
  const [stageFill, setStageFill] = useState(readStageFill);
  const [stageImmersive, setStageImmersive] = useState(readStageImmersive);
  // Immersive hides the panel column; this brings it back as an overlay.
  const [stagePanelsOpen, setStagePanelsOpen] = useState(false);
  const [queueSheetOpen, setQueueSheetOpen] = useState(false);
  const isPublicRoom = roomInfo?.visibility === 'public';
  const isSoloRoom = roomInfo?.mode === 'solo';
  const soloRoomRef = useRef(true);
  soloRoomRef.current = !roomInfo || isSoloRoom;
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
  const favoriteIds = useMemo(() => favoriteIdSet(favorites), [favorites]);
  const followHandles = useMemo(
    () => new Set(follows.map((entry) => entry.handle.toLowerCase())),
    [follows],
  );
  const queuedIds = useMemo(() => new Set(queue.map((item) => item.id)), [queue]);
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
  const membersMenuRef = useRef(null);
  const cipherRef = useRef(null);
  const videoRef = useRef(null);
  const playerRef = useRef(null);
  const currentItemRef = useRef(null);
  const offsetRef = useRef(0);
  const clockSamplesRef = useRef([]);
  const clockSampleAtRef = useRef(0);
  const clockPingRef = useRef(0);
  const clockTimersRef = useRef(new Set());
  const replayingRef = useRef(false);
  const clockRttRef = useRef(0);
  const debugVisibleRef = useRef(debugVisible);
  debugVisibleRef.current = debugVisible;
  const moreMenuRef = useRef(null);
  const stageMenuRef = useRef(null);
  const seenRef = useRef(new Set());
  const seekRefs = useMemo(createSeekRefs, []);
  const { seekValueRef, seekCommittedRef, pointerActiveRef,
    seekFallbackTimerRef, seekLiveRef, bufferedRangeEndRef, seekKeyDebounceRef } = seekRefs;
  // Debounces the room playback broadcast so a fast key-repeat scrub coalesces
  // into one PLAYBACK carrying the last landed position.
  const seekBroadcastTimerRef = useRef(null);
  // Our own latest playback anchor. A remote broadcast anchored clearly before
  // it (a pre-seek or pre-pause position) must not yank the picture backwards.
  // New items get a few seconds to settle before automatic repositioning.
  const initialQueueRoomRef = useRef('');
  const userSeenRef = useRef(null);
  if (!userSeenRef.current) userSeenRef.current = loadUserSeen(user.id, roomId);
  const peerSeenRef = useRef(new Map());
  // Playback time accumulated on the current item; one full second marks it seen.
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

  // useRoomLifecycle is called further down: it needs the playback refs, which
  // only exist after usePlaybackEngine. Hooks above it reach its send path
  // through this ref, resolved when they actually send, not at render time.
  const roomLifecycleRef = useRef(null);

  // ── useDiscovery — search requests, seen-set bookkeeping and the auto-feed gate.
  const {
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
  } = useDiscovery({
    user, socketRef, cipherRef, roomClosedRef, agentConnectedRef,
    sendEvent: (event, validate) => roomLifecycleRef.current.sendEvent(event, validate),
    setStatus, setSeenRevision,
    queueRef, currentItemRef,
    userSeenRef, peerSeenRef, watchProgressRef,
    recordSeenItem,
  });

  // Watched history record: newest first, capped at 100 entries.
  function recordSeenItem(item) {
    if (!item?.id) return;
    const result = recordSeenHistory(seenHistoryRef.current, item);
    if (!result.changed) return;
    persistSeenHistory(user.id, result.history);
    setSeenHistory(result.history);
  }

  // ── useRecommendation — candidate batches, requests and cooldown memory.
  // Room keeps the socket, queue and status line; the hook is handed them.
  const {
    recommendation,
    recommendPendingRef,
    recommendAttemptsRef,
    autoRefillSupportedRef,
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
  } = useRecommendation({
    user, roomId, clientIdRef, sideTab, drawerOpen,
    sendEvent: (event, validate) => roomLifecycleRef.current.sendEvent(event, validate),
    stampIntent: event => roomLifecycleRef.current.stampIntent(event),
    setStatus, serverNow,
    queueRef, queueCursorRef, currentItemRef,
    showItem, commitQueue, isSoloRoom, replayingRef,
    agentConnectedRef, searchPendingRef,
    canRequestDiscovery, topicsRef, seenRequestFields, setRequestFeedback,
  });

  // ── usePlaybackEngine — provides all playback state, refs, and player controls.
  // Call after videoRef/playerRef/currentItemRef are declared.
  const playbackEngine = usePlaybackEngine({ videoRef });
  const {
    playbackRef: hookPlaybackRef,
    seekingRef: hookSeekingRef,
    localAnchorRef: hookLocalAnchorRef,
    startGraceUntilRef: hookStartGraceUntilRef,
    correctionRef: hookCorrectionRef,
    followPendingRef: hookFollowPendingRef,
    mediaProgressRef: hookMediaProgressRef,
    bufferingRef: hookBufferingRef,
    debugStatsRef,
    autoplayBlockedRef: hookAutoplayBlockedRef,
    soundEnabledRef: hookSoundEnabledRef,
    userMutedRef: hookUserMutedRef,
    futureStartRef: hookFutureStartRef,
    selfPauseAtRef,
    selfPlayAtRef,
    playback,
    setPlayback,
    autoplayBlocked,
    isMuted,
    soundPrompt,
    controlsAwake,
    following,
    setFollowing,
    mediaSample,
    loading,
    buffering,
    mediaError,
    setMediaError,
    videoAspect,
    setVideoAspect,
    setLoading,
    setBuffering,
    setAutoplayBlocked,
    setSoundPrompt,
    setIsMuted,
    sampleMedia,
    playVideo,
    wakeControls,
    sleepControls,
    toggleControls,
    prepareShowItem,
    setupRetry,
  } = playbackEngine;

  // applyPlayback — delegates to the hook's applyPlayback with the App-level deps
  // closed over so every call site in App.jsx can just call applyPlayback(...).
  function applyPlayback(next, options = {}) {
    return playbackEngine.applyPlayback(next, options, {
      serverNow,
      clockSampleAtRef,
      setClockState,
      currentItemRef,
      localPlaybackEnabledRef,
      soloRoomRef,
      replayingRef,
      roomClosedRef,
      socketRef,
    });
  }

  // resumeFromGesture — wrapper that the JSX onClick handlers use directly.
  // Closes over App.jsx refs and calls playVideo with the local deps.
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

  // Follow the room's playback position: ping clock, then apply current state.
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

  // App.jsx aliases — points to the same ref objects the hook manages.
  // This lets every call site use the same names App.jsx has always used
  // (correctionRef, seekingRef, etc.) without having to import the hook.
  const correctionRef = hookCorrectionRef;
  const followPendingRef = hookFollowPendingRef;
  const mediaProgressRef = hookMediaProgressRef;
  const bufferingRef = hookBufferingRef;
  const seekingRef = hookSeekingRef;
  const localAnchorRef = hookLocalAnchorRef;
  const startGraceUntilRef = hookStartGraceUntilRef;
  const soundEnabledRef = hookSoundEnabledRef;
  const autoplayBlockedRef = hookAutoplayBlockedRef;
  const futureStartRef = hookFutureStartRef;
  const playbackRef = hookPlaybackRef;

  const [peerStatusTick, setPeerStatusTick] = useState(0);
  const [waitingForPeers, setWaitingForPeers] = useState(false);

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
        const result = await deliverRoomKeyToComputer(SERVER_URL, roomId, roomKey, ownerToken, account.token);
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
    waitRef.current = null;
    recoveryRef.current = null;
    socketRef.current?.disconnect();
  }, []);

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

  // A fresh estimate should not wait out the 15-second tick: the first sample
  // after joining or reconnecting may be the slowest one for minutes. Chain a
  // few pings back-to-back so the min-RTT estimator gets real competition
  // right away; each ping only adds a tiny /api/time request.
  async function warmClock() {
    for (let i = 0; i < 3; i += 1) {
      // Stop early once a sample is comfortably good; the interval keeps it fresh.
      if (clockRttRef.current > 0 && clockRttRef.current < 250) break;
      // eslint-disable-next-line no-await-in-loop
      const ok = await pingClock();
      if (!ok) break;
    }
  }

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
    if (!stageMenuOpen) return undefined;
    function closeOnOutside(event) {
      if (!stageMenuRef.current?.contains(event.target)) setStageMenuOpen(false);
    }
    function closeOnEscape(event) {
      if (event.key === 'Escape') setStageMenuOpen(false);
    }
    document.addEventListener('pointerdown', closeOnOutside);
    document.addEventListener('keydown', closeOnEscape);
    return () => {
      document.removeEventListener('pointerdown', closeOnOutside);
      document.removeEventListener('keydown', closeOnEscape);
    };
  }, [stageMenuOpen]);

  useEffect(() => {
    if (!bulkOpen && !drawerOpen) return undefined;
    function closeOnEscape(event) {
      if (event.key !== 'Escape' || document.querySelector('dialog[open]')) return;
      setDrawerOpen(false);
    }
    document.addEventListener('keydown', closeOnEscape);
    return () => document.removeEventListener('keydown', closeOnEscape);
  }, [bulkOpen, drawerOpen]);

  function commitQueue(items) {
    // Commits queue to state. queueRef is updated by useLayoutEffect in useQueue.
    hookCommitQueue(items);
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

  const [currentItem, setCurrentItem] = useState(null);

  // Moving to another video ends the follow insertion chain: the next enqueued
  // follow video goes right after whatever is playing then.
  useEffect(() => { followAnchorRef.current = ''; }, [currentItem?.id]);

  function showItem(items, index, options = {}) {
    clearTimeout(futureStartRef.current);
    expectedSourceRef.current = "";
    correctionRef.current = {};
    followPendingRef.current = false;
    seekCommittedRef.current = { value: null, at: 0 };
    seekValueRef.current = 0;
    mediaProgressRef.current = { position: 0, at: 0 };
    ({ items, index } = trimPlayed(items, index));
    const item = items[index];
    if (!item) return;
    // Recovery and mid-video joins hand in the room's live position so the
    // first frame lands there instead of flashing 0:00.
    const initialPositionMs = Math.max(0, Number(options.initialPositionMs) || 0);
    // Clear all seek timers (hook's two + the room broadcast coalescer).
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
      positionMs: initialPositionMs,
      paused: Boolean(options.paused),
      anchorServerMs: Number(options.anchorServerMs) || serverNow(),
      rate: 1,
      updatedBy: options.updatedBy || clientIdRef.current,
    };
    playbackRef.current = initial;
    // The element is still loading, and the clock may be mid-calibration; keep
    // automatic hard seeks away for a moment so the opening frames do not jump
    // back to 0. Rate nudges still run, so a late viewer converges fast.
    startGraceUntilRef.current = serverNow() + START_GRACE_MS;
    localAnchorRef.current = { at: Date.now(), anchorServerMs: initial.anchorServerMs };
    setPlayback(initial);
  }

  // ── useRoomLifecycle — socket join/reconnect, intent stamping, the encrypted
  // send path, signal recovery/status and the playback broadcasts. Declared
  // after showItem so its deps can include the queue and playback refs.
  const roomLifecycle = useRoomLifecycle({
    name, roomId, account, roleRef,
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
    joinRoom,
    retryRoomConnection,
    stampIntent,
    sendEvent,
    broadcastPlayback,
    sendSeek,
    publishStatus,
    tickCoordination,
    handleRoomClosed,
  } = roomLifecycle;

  // ── useFollows — refresh of followed authors through the local extension.
  // The list itself lives above so the encrypted library can sync it.
  const followsFeed = useFollows({
    user,
    follows,
    followsRef,
    active: sideTab === 'follows',
    joined,
    cache: followFeedCache,
    agentConnected,
    serverUrl: SERVER_URL,
    sendEvent,
    commitFollows: (next) => commitFollows(next),
    onCacheChange: (update) => commitFollowFeedCache(update),
    enqueueItems: (items) => enqueueFollowItems(items),
    setStatus,
    pullLibrary: () => pullLibrary(),
    pageSize: recommendation.settings.followPageSize,
  });

  useEffect(() => {
    if (!joined || roomClosed || !agentConnected || playback?.paused !== false
      || !autoRefillSupportedRef.current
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
    void requestRecommendation({ origin: 'auto', mode: 'mixed' });
  }, [
    joined, roomClosed, agentConnected, playback?.paused, queue, queueCursor,
    participants, searchBusy, recommendation.autoRefill,
    recommendation.settings.autoQueueThreshold, recommendation.settings.maxQueueItems,
  ]);

  useEffect(() => {
    if (!joined || !agentConnected || libraryState !== 'ready'
      || roomInfo?.ownerUserId !== user.id || !topics.length
      || initialQueueRoomRef.current === roomId) return;
    if (queueRef.current.length || currentItemRef.current) return;
    initialQueueRoomRef.current = roomId;
    void requestInitialQueue();
  }, [joined, agentConnected, libraryState, roomInfo?.ownerUserId, user.id, roomId, topics]);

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

  const likeRequestsRef = useRef(new Map());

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

  function clearSeenHistory() {
    wipeSeenHistory(user.id);
    setSeenHistory([]);
    setStatus('已清空看过记录');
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

  // ---------------------------------------------------------------------------
  // Followed X authors. The list is private to the account: it mirrors to this
  // browser and rides the encrypted library, never a room event. Only queueing
  // a video is broadcast.
  // ---------------------------------------------------------------------------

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
    const allowed = new Set(followsRef.current.map((entry) => entry.handle.toLowerCase()));
    const merged = mergeFollowFeed(followFeedCacheRef.current, update);
    const cache = {
      ...merged,
      groups: merged.groups.filter((group) => allowed.has(group.handle.toLowerCase())),
    };
    followFeedCacheRef.current = cache;
    setFollowFeedCache(cache);
    persistFollowFeedCache(user.id, cache);
  }

  function followAuthor(raw) {
    const handle = normalizeHandle(typeof raw === 'string' ? raw : raw?.handle);
    if (!handle) {
      setStatus('无法识别这个账号，请填 @handle 或主页链接');
      return false;
    }
    const key = handle.toLowerCase();
    if (followsRef.current.some(entry => entry.handle.toLowerCase() === key)) {
      setStatus(`已经关注 @${handle}`);
      return false;
    }
    const followsLimit = recommendation.settings.followsLimit;
    if (followsRef.current.length >= followsLimit) {
      setStatus(`最多关注 ${followsLimit} 位作者，先取消一些`);
      return false;
    }
    const seed = typeof raw === 'object' && raw ? raw : {};
    commitFollows([
      cleanFollow({ handle, name: seed.name, avatar: seed.avatar, addedAt: Date.now() }),
      ...followsRef.current,
    ]);
    setStatus(`已关注 @${handle}，在右侧“关注”里可以查看更新`);
    return true;
  }

  function unfollowAuthor(raw) {
    const handle = normalizeHandle(typeof raw === 'string' ? raw : raw?.handle);
    if (!handle) return;
    const next = withoutFollow(followsRef.current, handle);
    if (next.length === followsRef.current.length) return;
    commitFollows(next);
    setStatus(`已取消关注 @${handle}`);
  }

  function toggleFollowAuthor(raw) {
    const handle = normalizeHandle(typeof raw === 'string' ? raw : raw?.handle);
    if (!handle) {
      setStatus('这条视频没有可关注的作者');
      return;
    }
    const key = handle.toLowerCase();
    if (followsRef.current.some(entry => entry.handle.toLowerCase() === key)) {
      unfollowAuthor(handle);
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
    for (const item of Array.isArray(items) ? items : []) {
      if (!item?.id || known.has(item.id)) continue;
      if (queueRef.current.length + accepted.length >= recommendation.settings.maxQueueItems) break;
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

  async function playFavorite(item) {
    if (!item) return;
    if (queueAdmission(queueRef.current, item.id, recommendation.settings.maxQueueItems) === 'full') {
      setStatus('队列已满，先清理一些再载入收藏');
      return;
    }
    const result = await sendEvent({ type: MSG.QUEUE_ADD, items: [item], selectItemId: item.id });
    if (result.ok) setStatus(`已发送载入请求：@${item.handle || item.id}`);
  }

  async function queueFavorite(item) {
    if (!item) return;
    const admission = queueAdmission(queueRef.current, item.id, recommendation.settings.maxQueueItems);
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
    const played = Math.max(0, queueCursorRef.current);
    const shared = isSoloRoom ? '' : '此操作会同步影响房间内所有观看者。';
    const details = kind === 'replace'
      ? { title: '用收藏替换队列？', message: `将用 ${favoriteQueueBatch(favorites, recommendation.settings.maxQueueItems).length} 条收藏替换当前 ${items.length} 条队列，载入第一条并暂停。${shared}` }
      : kind === 'clear-pending'
        ? { title: '清空待播视频？', message: `将删除当前视频后面的 ${pending} 条视频，当前播放不变。${shared}` }
        : kind === 'clear-played'
          ? { title: '清理已播记录？', message: `将清空当前视频之前的 ${played} 条已播记录，当前播放不变。${shared}` }
          : { title: '删除当前视频？', message: `将移除正在观看的视频，并切换到剩余队列中的视频；队列为空时停止。${shared}` };
    setDialogError('');
    setConfirmation({ kind, itemId, currentId, ids: items.map(item => item.id), ...details });
  }

  async function useFavoritesAsQueue(confirmed = false, validate = () => true) {
    if (!favorites.length) { setStatus('还没有收藏的视频'); return; }
    if (!confirmed && queueRef.current.length) { askQueueConfirmation('replace'); return; }
    const items = favoriteQueueBatch(favorites, recommendation.settings.maxQueueItems);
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
        : await sendEvent({ type: MSG.QUEUE_EDIT, action: confirmation.kind, itemId: confirmation.itemId }, validate);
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
      // If this device had no local edits since the last pull, the cloud copy
      // wins (another device may have added something newer). Otherwise keep
      // local additions in front and append the remote ones.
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
      // The feed cache is derived: per handle, the newer check wins, so a
      // phone and a desktop that refreshed different authors both keep theirs.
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
      // Create the remote record on first use, or upload entries this device
      // had before the account library existed. Only clear an earlier failure
      // once both kinds have gone through, so one successful upload cannot
      // hide the other kind's error.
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
    // The library belongs to the signed-in account, so this runs once per Room.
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

  function manageQueue(action, itemId = '') {
    // clear-played now removes real history, and clear-pending/removing the
    // current item change what everyone is watching: all three ask first.
    if (action === 'clear-pending' || action === 'clear-played'
      || (action === 'remove' && itemId === currentItemRef.current?.id)) {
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
    // (its fromItemId now sits behind the cursor) but still advances every
    // other viewer.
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
    if (!current || index <= 0) {
      setStatus('已经是队列第一条');
      return;
    }
    const target = items[index - 1];
    if (!target) return;
    const paused = Boolean(playbackRef.current?.paused ?? true);
    // Waiting for the encrypted round trip makes a swipe look like it
    // overshot and snapped back. Move locally first, exactly like queueNext,
    // and let the echoed QUEUE_PREV be ignored.
    showItem(items, index - 1, {
      paused,
      anchorServerMs: serverNow(),
      updatedBy: clientIdRef.current,
    });
    sendEvent({
      type: MSG.QUEUE_PREV,
      fromItemId: current.id,
      toItemId: target.id,
      paused,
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
    // A jump only moves the cursor: the list is the room's play order, so
    // reordering it would move every played entry under everyone's cursor.
    const intent = stampIntent({ type: MSG.QUEUE_JUMP, fromItemId, toItemId: target.id, index, paused: Boolean(playbackRef.current?.paused ?? true) });
    // Switch locally before the encrypted round trip so the click feels direct.
    // The echoed QUEUE_JUMP is ignored by this client (its fromItemId now sits
    // behind the cursor) but still moves every other viewer.
    showItem(items, index, {
      paused: Boolean(playbackRef.current?.paused ?? true),
      anchorServerMs: serverNow(),
      updatedBy: clientIdRef.current,
    });
    sendEvent(intent);
  }

  async function handleEnvelope(envelope) {
    if (!envelope || !cipherRef.current) return;
    const dedupeKey = String(envelope.senderId) + ":" + String(envelope.clientSeq);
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
    if (eventFields(event, currentItemRef.current?.id || "").length) intentClockRef.current.observe(event.version);
    if (!acceptIntent(roomSyncRef.current, event, { local: envelope.senderId === clientIdRef.current, currentItemId: currentItemRef.current?.id || "" })) return;
    if (event.type === MSG.PLAYBACK && event.advanceId) {
      completedAdvancesRef.current.add(event.advanceId);
      if (completedAdvancesRef.current.size > 100) completedAdvancesRef.current.delete(completedAdvancesRef.current.values().next().value);
    }
    if (eventFields(event, currentItemRef.current?.id || "").some(f => f !== "queue") && envelope.senderId !== clientIdRef.current) waitRef.current = event.advance || null;

    dispatchRoomEvent(envelope, event, {
      MSG, dedupeKey,
      clientIdRef, seenRef, replayingRef,
      intentClockRef, roomSyncRef, currentItemRef, seekingRef, playbackRef,
      localAnchorRef, videoRef, roomPositionMs, serverNow, applyPlayback,
      queueRef, queueCursorRef, autoFeedSuppressedItemRef,
      showItem: (items, index, opts) => showItem(items, index, opts),
      commitQueue: (items) => hookCommitQueue(items),
      setQueueCursor: (v) => setQueueCursor(v),
      setPlayback, setChat, setStatus,
      setRequestFeedback, setPositionMs, setDuration,
      clearSearchPending, discoveryRequestsRef, ignoredDiscoveryRef,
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

  async function togglePlay() {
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

  // The native video fullscreen button only makes sense where the Element
  // fullscreen API is unavailable but the element path exists — iPhone Safari
  // in practice. videoRef is stable, so this is a cheap read on every render.
  const nativeVideoFullscreenOnly = typeof document !== 'undefined'
    && !(document.fullscreenEnabled || document.webkitFullscreenEnabled)
    && typeof videoRef.current?.webkitEnterFullscreen === 'function';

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

  // These are thin wrappers around the useSeek hook. The hook owns all mutable
  // seek state (timers, pointer, drag position). The wrappers add the room-sync
  // side-effects — setting seekingRef, correctionRef, and sendSeek — which are
  // the only reasons these functions live in the Room component rather than in
  // the hook itself.
  function beginSeek() {
    hookBeginSeek();
    seekingRef.current = true;
  }
  function onSeek(event) {
    const before = seekingRef.current;
    hookOnSeek(event);
    // seekingRef becomes true when onSeek modifies the drag value away from the
    // last committed position (i.e. when the user is actively dragging the bar).
    if (!before) seekingRef.current = true;
  }
  function endSeek(value) {
    if (!seekingRef.current) return;
    hookEndSeek({ value });
    seekingRef.current = false;
    correctionRef.current = { lastSeekAt: serverNow() };
    sendSeek(seekRefs.seekValueRef.current);
  }

  // Hook instance — owns all seek refs, timers, and global pointer listeners.
  const { beginSeek: hookBeginSeek, onSeek: hookOnSeek, applySeekValue: hookApplySeekValue,
    endSeek: hookEndSeek, commitSeekDebounced, clearSeekTimers, seekInputRef } =
    useSeek({ videoRef, seekRef: seekRefs, onCommit: () => endSeek() });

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
  const [captionExpanded, setCaptionExpanded] = useState(false);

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
          requestRecommendation({ origin: 'auto', mode: recommendation.settings.defaultRecommendMode || 'mixed' });
          return;
        }
        setStatus('已经是队列最后一条');
      } else {
        setStatus('已经是队列第一条');
      }
    },
  });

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
    if (soloRoomRef.current && localRate !== 1) {
      try { video.playbackRate = localRate; } catch { /* Not ready yet. */ }
    }
    // Shared rooms: land on the room's live position before the first frame
    // moves. This is the one moment a seek is invisible — the picture has not
    // started yet — so a late joiner or a slow follower never flashes 0:00 or
    // starts a second behind.
    if (!soloRoomRef.current && !seekingRef.current && playbackRef.current) {
      const target = roomPositionMs(playbackRef.current, serverNow()) / 1000;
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

  useEffect(() => {
    hookUserMutedRef.current = userMuted;
    const video = videoRef.current;
    if (!video || !localPlaybackEnabledRef.current) return;
    video.volume = volume;
    if (userMuted) {
      video.muted = true;
      setIsMuted(true);
    }
  }, [volume, userMuted, localPlaybackEnabled, currentItem?.id]);

  // A rate chosen before the current media loaded must survive every new
  // source, so reapply it whenever the saved preference or the solo flag
  // changes; the shared-room sync loop owns playbackRate elsewhere.
  useEffect(() => {
    const video = videoRef.current;
    if (!video || !soloRoomRef.current || !localPlaybackEnabledRef.current) return;
    try { video.playbackRate = localRate; } catch { /* Not ready yet. */ }
  }, [localRate]);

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

  function sendChat(event, retryText) {
    if (event) event.preventDefault();
    const text = (retryText ?? chatInput).trim();
    if (!text) return;
    const retrying = typeof retryText === 'string';
    sendEvent({ type: MSG.CHAT, text: text.slice(0, 500) }).then((outcome) => {
      if (outcome.ok) {
        setChatFailed('');
        return;
      }
      // Keep the text so the panel can offer a one-click resend; the composer
      // keeps its own draft either way.
      setChatFailed(outcome.retryable === false ? '' : text);
      setStatus(outcome.message);
    });
    if (!retrying) setChatInput('');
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
      // sampleMedia called without debugVisibleRef → only updates mediaProgressRef, no state.
      sampleMedia({ serverNow, roomPositionMs, debugVisibleRef, clockRttRef });
      publishStatus();
      tickCoordination();
      // Surface a coordinated switch while the room waits for every device to
      // buffer to the same point; the value only flips when waiting starts/ends.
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
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target?.isContentEditable) return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.key === 'Escape') {
        // Native fullscreen handles its own Escape; this closes the iOS
        // fixed-overlay fallback.
        setTheater(false);
        return;
      }
      if (!playerRef.current) return;
      if (event.key === ' ') {
        if (tag === 'BUTTON' || tag === 'A') return;
        event.preventDefault();
        void playerApiRef.current?.togglePlay();
      } else if (event.key === 'ArrowLeft') {
        event.preventDefault();
        playerApiRef.current?.seekBy(-10);
      } else if (event.key === 'ArrowRight') {
        event.preventDefault();
        playerApiRef.current?.seekBy(10);
      } else if (event.key === 'm' || event.key === 'M') {
        event.preventDefault();
        playerApiRef.current?.toggleMute();
      } else if (event.key === 'f' || event.key === 'F') {
        event.preventDefault();
        playerApiRef.current?.toggleFullscreen();
      } else if (event.key === 'ArrowDown' || event.key === 'j' || event.key === 'J') {
        event.preventDefault();
        playerApiRef.current?.queueNext();
      } else if (event.key === 'ArrowUp' || event.key === 'k' || event.key === 'K') {
        event.preventDefault();
        playerApiRef.current?.queuePrev();
      }
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const { prefetchRef, prefetchUrl } = usePrefetch({
    nextItem,
    qualityPref,
    joined,
    localEnabled: localPlaybackEnabled,
    isSoloRoom,
    targetSeconds: recommendation.settings.prefetchTargetSeconds,
    // Every theater room benefits: someone is likely to swipe to the next clip
    // within a second or two, so warm it early instead of after three seconds.
    minStartSeconds: stage ? 0.8 : recommendation.settings.prefetchMinStartSeconds,
  });

  // Two-ahead video warm-up for the theater: a second fast swipe lands on a
  // video whose first seconds are already in the HTTP cache. Gated to good
  // connections, and only after the poster warm-up below.
  const { warmRef, warmUrl } = useWarmAhead({
    aheadItem: stage && queueCursor >= 0 ? (queue[queueCursor + 2] || null) : null,
    qualityPref,
    joined,
    localEnabled: localPlaybackEnabled,
    stage,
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

  // Action bag for the memoized Player. A ref keeps its identity stable across
  // renders, so memo() isn't defeated by freshly created closures; Player reads
  // the latest handlers through api.current at call time. Declared up here so
  // the hook order holds across the gates returned below.
  const playerApiRef = useRef(null);

  // Stable identities for the memoized side panels. Their data props still
  // change when the queue, chat or favorites change; the handlers do not, so a
  // status signal or an unrelated state update no longer re-renders them.
  const requestSearchStable = useEvent(requestSearch);
  const randomSearchStable = useEvent(randomSearch);
  const onSelectTab = useEvent(openSideTab);
  const onCloseDrawer = useEvent(() => setDrawerOpen(false));
  const onToggleManaging = useEvent(() => setQueueManaging(value => !value));
  const onOpenBulk = useEvent(() => setBulkOpen(true));
  const onJumpToItem = useEvent((index) => queueJump(index));
  const onManageQueue = useEvent((action, itemId) => manageQueue(action, itemId));
  const onToggleFavoriteItem = useEvent((item) => toggleFavoriteItem(item));
  const onToggleFollowAuthor = useEvent((item) => toggleFollowAuthor(item));
  const onToggleTopicsEditing = useEvent(() => setTopicsEditing(value => !value));
  const onAddTopic = useEvent(() => addTopicPreset());
  const onRemoveTopic = useEvent((topic) => removeTopicPreset(topic));
  const onSearchTopic = useEvent((topic) => searchTopic(topic));
  const onRequestRecommendation = useEvent((mode) => requestRecommendation({ origin: 'manual', mode }));
  const onRecommendCandidate = useEvent((item, action, placement) => recommendCandidateAction(item, action, placement));
  const onAcceptAllCandidates = useEvent(() => acceptAllCandidates());
  const onToggleAutoRefill = useEvent(() => toggleAutoRefill());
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
  const onSendChat = useEvent((event, retryText) => sendChat(event, retryText));
  const senderName = useEvent((senderId) => {
    if (senderId === 'agent') return '电脑端';
    return participants.find((participant) => participant.clientId === senderId)?.name
      || senderId.slice(0, 8);
  });
  const search = useMemo(() => ({
    searchQuery, setSearchQuery, searchBusy,
    requestSearch: requestSearchStable, randomSearch: randomSearchStable,
  }), [searchQuery, searchBusy, requestSearchStable, randomSearchStable]);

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
                {isPublicRoom ? '公开房间' : isSoloRoom ? '私人房间' : '房间'} {roomId}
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
  // peerStatusTick re-renders this view whenever a peer's STATUS lands, so the
  // member menu and sync hint stay live without polling React state.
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
  // Action bag for the memoized Player, read through api.current at call time.
  playerApiRef.current = {
    setLoading, setBuffering, setMediaError, setIsMuted, setAutoplayBlocked, setSoundPrompt,
    setMoreOpen, setBulkOpen, setDebugVisible, setIsFullscreen,
    applyPlayback,
    serverNow,
    sampleMedia: () => sampleMedia({ serverNow, roomPositionMs, debugVisibleRef, clockRttRef }),
    notePlaybackProgress,
    onLoadedMetadata,
    onVideoError,
    onVideoClick,
    stagePointerDown: stageGesture.onPointerDown,
    toggleStageImmersive,
    switchShell,
    stageWasGestureFlip: stageGesture.wasGestureFlip,
    stageConsumeGestureFlip: stageGesture.consumeGestureFlip,
    toggleStageFill,
    queueNext,
    queuePrev,
    broadcastPlayback,
    sendEvent,
    setStatus,
    retryVideo,
    changeHostPlayback,
    resumeFromGesture,
    togglePlay,
    toggleMute,
    handleMediaPause,
    handleMediaPlay,
    changeVolume,
    toggleFullscreen,
    toggleNativeVideoFullscreen,
    followRoom,
    favoriteCurrentItem,
    toggleFollowAuthor,
    requestExploreNext,
    seekBy,
    chooseQuality,
    chooseLocalRate,
    beginSeek,
    endSeek,
    onSeek,
    commitSeekDebounced,
    wakeControls,
  };

  // One queue surface, two homes: the dock on desktop, the bottom sheet on
  // phones. Same element, so the queue's behaviour and state are identical.
  const queuePanelNode = (
    <QueuePanel
      queue={queue}
      queueCursor={queueCursor}
      isSoloRoom={isSoloRoom}
      managing={queueManaging}
      sheetOpen={stage && stageNarrow ? queueSheetOpen : false}
      favoriteIds={favoriteIds}
      followHandles={followHandles}
      onToggleFollowAuthor={onToggleFollowAuthor}
      onToggleManaging={onToggleManaging}
      onBulkOpen={onOpenBulk}
      onJump={(index) => {
        onJumpToItem(index);
        // Picking a video is done with the queue: get the sheet out of the way.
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
            <span className="room-badge" title="私人房间，只有创建者能进入">私人</span>
          ) : null}
          <MembersMenu
            menuRef={membersMenuRef}
            open={membersOpen}
            onToggle={() => setMembersOpen(open => !open)}
            people={people}
            capacity={capacity}
            ownClientId={clientIdRef.current}
            peerLabel={(person) => peerPlaybackLabel(peerStatusRef.current.get(person.clientId), serverNow(), person)}
          />
        </div>
        <div className="topbar-right">
          {waitingForPeers && !isSoloRoom ? (
            <span className="room-state pending peer-sync-chip" title="正在等待所有设备缓冲到同一进度后同时开播">
              <span className="status-dot pending" />
              <span>等待同伴就绪</span>
            </span>
          ) : null}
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
            className="icon-button topbar-logout"
            onClick={onLogout}
            title="退出登录"
            aria-label="退出登录"
          >
            <Icon name="x" size={16} />
          </button>
          <ThemeToggle theme={theme} onToggle={toggleTheme} />
          {stage ? (
            // Narrow stage screens hide the account, theme and logout controls
            // above; this menu keeps them reachable inside the top capsule.
            <div className="menu-anchor stage-topbar-menu" ref={stageMenuRef}>
              <button
                type="button"
                className={`icon-button${stageMenuOpen ? ' active' : ''}`}
                onClick={() => setStageMenuOpen(open => !open)}
                title="账户与设置"
                aria-label="账户与设置"
                aria-haspopup="menu"
                aria-expanded={stageMenuOpen}
              >
                <Icon name="chevron-down" size={16} />
              </button>
              {stageMenuOpen ? (
                <div className="menu-popover" role="menu" aria-label="账户与设置">
                  <div className="menu-group">
                    <span className="menu-label">账户</span>
                    <span className="menu-item menu-item-static">
                      <Icon name="users" size={15} />
                      <span>{user.displayName}{user.isComputer ? ' · 电脑端' : ''}</span>
                    </span>
                    <button
                      type="button"
                      role="menuitem"
                      className="menu-item"
                      onClick={() => { setStageMenuOpen(false); onLogout(); }}
                    >
                      <Icon name="x" size={15} />
                      <span>退出登录</span>
                    </button>
                  </div>
                  <div className="menu-group">
                    <button
                      type="button"
                      role="menuitem"
                      className="menu-item"
                      onClick={() => { setStageMenuOpen(false); toggleTheme(); }}
                    >
                      <Icon name={theme === 'dark' ? 'sun' : 'moon'} size={15} />
                      <span>{theme === 'dark' ? '切换到浅色' : '切换到深色'}</span>
                    </button>
                  </div>
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      </header>

      <main className="workspace">
        <section className="stage" aria-label="播放器" ref={setStageEl}>
          {stage ? <StageHud ref={stageHudRef} /> : null}
          {stage && stageImmersive ? (
            <button
              type="button"
              className={`stage-panels-toggle${stagePanelsOpen ? ' active' : ''}`}
              onClick={() => setStagePanelsOpen(open => !open)}
              aria-expanded={stagePanelsOpen}
              title={stagePanelsOpen ? '收起面板' : '打开面板'}
            >
              <Icon name="panel" size={16} />
              <span>面板</span>
            </button>
          ) : null}
          {currentItem ? (
            <>
              <Player
                videoRef={videoRef}
                playerRef={playerRef}
                seekInputRef={seekInputRef}
                moreMenuRef={moreMenuRef}
                watchProgressRef={watchProgressRef}
                currentItemRef={currentItemRef}
                playbackRef={playbackRef}
                seekingRef={seekingRef}
                localPlaybackEnabledRef={localPlaybackEnabledRef}
                socketRef={socketRef}
                participantsRef={participantsRef}
                peerStatusRef={peerStatusRef}
                clientIdRef={clientIdRef}
                sessionIdRef={sessionIdRef}
                queueRef={queueRef}
                queueCursorRef={queueCursorRef}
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
                followAuthorActive={Boolean(currentItem?.handle)
                  && followHandles.has(String(currentItem.handle).toLowerCase())}
                exploreNextBusy={exploreNextBusy}
                agentConnected={agentConnected}
                queueLength={queue.length}
                queueCursor={queueCursor}
                maxQueueItems={recommendation.settings.maxQueueItems}
                exploreNextLimit={recommendation.settings.exploreNextLimit}
                syncLabel={syncStatus.label}
                syncTone={syncStatus.tone}
                syncTitle={`${syncStatus.detail}：${localPlaybackLabel(playbackState)}${peerWatch.detail ? `；同伴${peerWatch.detail}` : ''}`}
              />

              {/* display: contents in the classic shell, so the wrapper is
                  layout-neutral there and only becomes the dock in stage mode. */}
              <div className="stage-dock">
              {stageQueueBar ? (
                // Phones keep the dock to a single row: the full queue lives
                // in the sheet this pill opens.
                <button
                  type="button"
                  className="stage-queue-pill"
                  onClick={() => setQueueSheetOpen(true)}
                  aria-expanded={queueSheetOpen}
                  title="展开队列"
                >
                  <Icon name="film" size={15} />
                  <span className="stage-queue-pill-label">{queueManaging ? '正在管理队列' : '队列'}</span>
                  <span className="stage-queue-pill-count mono">
                    {queue.length ? `${queueCursor + 1}/${queue.length}` : '0/0'}
                  </span>
                  <Icon name="chevron-up" size={15} />
                </button>
              ) : queuePanelNode}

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

              <article className={`now-playing${captionExpanded ? ' is-expanded' : ''}`}>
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
                  <p
                    onClick={stage ? () => {
                      setCaptionExpanded(value => !value);
                      wakeControls();
                    } : undefined}
                    title={stage ? (captionExpanded ? '点击收起文案' : '点击展开全文') : undefined}
                  >
                    {currentItem.text}
                  </p>
                ) : (
                  <p className="muted">这条视频没有文字内容</p>
                )}
              </article>
              </div>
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
              {stage ? (
                <button type="button" className="text-button" onClick={switchShell}>
                  切换到经典界面
                </button>
              ) : (
                <button type="button" className="text-button" onClick={switchShell}>
                  切换到手机剧场
                </button>
              )}
            </div>
          )}
        </section>

        <aside className={`side${drawerOpen ? ' drawer-open' : ''}`}>
          <SideTabs
            active={sideTab}
            onSelect={onSelectTab}
            onClose={onCloseDrawer}
            role={role}
            favoriteCount={favorites.length}
            seenCount={seenHistory.length}
            followCount={follows.length}
            chatCount={chat.length}
          />

          {requestFeedback ? <div className="request-feedback" role="status">
            <span>{requestFeedback.message}</span>
            {requestFeedback.retry ? <button type="button" className="request-retry" onClick={retryDiscovery}>重试</button> : null}
          </div> : null}
          <DiscoveryPanel
            active={sideTab === 'discover'}
            isPublicRoom={isPublicRoom}
            agentConnected={agentConnected}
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
            onAcceptAll={onAcceptAllCandidates}
            onToggleAutoRefill={onToggleAutoRefill}
            followHandles={followHandles}
            onToggleFollow={onToggleFollowAuthor}
          />

          <FavoritesPanel
            active={sideTab === 'favorites'}
            favorites={favorites}
            queue={queue}
            currentItem={currentItem}
            onUseAsQueue={onUseFavoritesAsQueue}
            onPlay={onPlayFavorite}
            onQueue={onQueueFavorite}
            onRemove={onRemoveFavorite}
            onOpenDiscover={onOpenDiscover}
          />

          <SeenHistoryPanel
            active={sideTab === 'seen'}
            history={seenHistory}
            queue={queue}
            currentItem={currentItem}
            onPlay={onPlayHistoryItem}
            onQueue={onQueueHistoryItem}
            onClear={onClearSeenHistory}
          />

          <FollowsPanel
            active={sideTab === 'follows'}
            follows={follows}
            feed={followsFeed.feed}
            busy={followsFeed.busy}
            busyKey={followsFeed.busyKey}
            error={followsFeed.error}
            notice={followsFeed.notice}
            extensionId={followsFeed.extensionId}
            bridgeAvailable={followsFeed.bridgeAvailable}
            agentOnline={followsFeed.agentOnline}
            queuedIds={queuedIds}
            onConnectExtension={onConnectFollowExtension}
            onAdd={onAddFollow}
            onRemove={onRemoveFollow}
            onRefreshAuthor={onRefreshFollowAuthor}
            onQueueItems={onQueueFollowItems}
            onOpenDiscover={onOpenDiscover}
          />

          <SettingsPanel
            active={sideTab === 'settings'}
            libraryState={libraryState}
            libraryError={libraryError}
            libraryBusy={libraryBusy}
            stateLabel={libraryStateLabel}
            syncedLabel={librarySyncedLabel}
            onSyncNow={syncLibraryNow}
          />

          <ParsePanel
            visible={role === 'host' && sideTab === 'parse'}
            role={role}
            agentConnected={agentConnected}
            isSoloRoom={isSoloRoom}
            hostPlayback={hostPlayback}
            onChangeHostPlayback={changeHostPlayback}
            user={user}
            ownerToken={ownerToken}
            computerDelivery={computerDelivery}
            tweetId={tweetId}
            onTweetId={setTweetId}
            onResolve={resolveTweet}
          />

          {ownerToken ? (
            <ManagePanel
              visible={sideTab === 'settings'}
              isPublicRoom={isPublicRoom}
              roomName={roomInfo?.name || ''}
              manageName={manageName}
              onManageName={setManageName}
              manageBusy={manageBusy}
              manageError={manageError}
              onRename={renameRoom}
              confirmDestroy={confirmDestroy}
              onConfirmDestroy={setConfirmDestroy}
              onDestroy={destroyRoom}
            />
          ) : null}

          <ChatPanel
            active={sideTab === 'chat'}
            messages={chat}
            input={chatInput}
            onInput={setChatInput}
            onSend={onSendChat}
            failedText={chatFailed}
            onResend={onSendChat}
            ownClientId={clientIdRef.current}
            listRef={chatListRef}
            senderName={senderName}
          />

          <RoomInfoPanel
            visible={sideTab === 'settings'}
            roomId={roomId}
            isPublicRoom={isPublicRoom}
            roomInfo={roomInfo}
            decryptFailures={decryptFailures}
            envelopeLog={envelopeLogRef.current}
            serverUrl={SERVER_URL}
            agentUrl={AGENT_URL}
          />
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

      {/* Phone queue sheet: the dock's pill expands the full queue here, with
          the same QueuePanel every other surface uses. Kept mounted so the
          slide-down has something to animate, and hidden with visibility so
          its buttons leave the tab order while closed. */}
      {stage && stageNarrow ? (
        <>
          <button
            type="button"
            className={`stage-sheet-scrim${queueSheetOpen ? ' is-on' : ''}`}
            aria-label="收起队列"
            tabIndex={queueSheetOpen ? 0 : -1}
            onClick={() => setQueueSheetOpen(false)}
          />
          <section
            className={`stage-sheet${queueSheetOpen ? ' is-on' : ''}`}
            role="dialog"
            aria-modal="true"
            aria-label="队列"
            aria-hidden={!queueSheetOpen}
          >
            <header className="stage-sheet-head">
              <span className="stage-sheet-title">队列</span>
              <button
                type="button"
                className="icon-button"
                onClick={() => setQueueSheetOpen(false)}
                aria-label="收起队列"
              >
                <Icon name="chevron-down" size={16} />
              </button>
            </header>
            <div className="stage-sheet-body">
              {queuePanelNode}
              {topicStripNode}
            </div>
          </section>
        </>
      ) : null}

      {stage && stageImmersive && stagePanelsOpen ? (
        <button
          type="button"
          className="stage-panels-scrim"
          aria-label="收起面板"
          onClick={() => setStagePanelsOpen(false)}
        />
      ) : null}

      {!isFullscreen && !theater ? (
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

  const stageId = stageIdFromPath();
  if (stageId) return <Room roomId={stageId} account={account} onLogout={logout} shell="stage" />;
  const roomId = roomIdFromPath();
  if (!roomId) return <Home account={account} onLogout={logout} />;
  return <Room roomId={roomId} account={account} onLogout={logout} />;
}
