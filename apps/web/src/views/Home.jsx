import React, { useEffect, useState } from 'react';
import { ROOM_CAPACITY } from '@wt/shared';
import { useAdminRoom } from '../room/useAdminRoom.js';
import { ROOM_MODE_LABEL } from '../room/constants.js';
import AdminConsole from '../room/components/AdminConsole.jsx';
import { AGENT_URL, SERVER_URL } from '../config.js';
import { formatRelativeTime } from '../utils/time.js';
import { Icon } from '../icons.jsx';
import { useTheme } from '../theme.js';
import { Brand, FloatingToast, ThemeToggle } from '../components/Chrome.jsx';

export default function Home({ account, onLogout }) {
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
    if (!myRoomsLoaded || user.isComputer || user.isAdmin) return;
    const homeKey = `wt:homeSeen:${user.id}`;
    if (sessionStorage.getItem('wt:resumeOnce') !== '1' && sessionStorage.getItem(homeKey)) return;
    sessionStorage.setItem(homeKey, '1');
    sessionStorage.removeItem('wt:resumeOnce');
    const latest = myRooms.filter(room => room.mode === 'solo' && room.isOwner && sessionStorage.getItem(`wt:key:${room.roomId}`)).sort(
      (a, b) => new Date(b.lastActive || 0).getTime() - new Date(a.lastActive || 0).getTime(),
    )[0];
    if (latest) location.href = `/s/${latest.roomId}`;
    else void createRoom('solo');
  }, [myRoomsLoaded, myRooms, user.id, user.isComputer, user.isAdmin, createRoom]);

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

          {error ? <p className="error" role="alert">{error}</p> : null}



          <div className="mode-picker" role="radiogroup" aria-label="房间类型">
            <button
              type="button"
              role="radio"
              aria-checked={mode === 'solo'}
              className={`mode-option ${mode === 'solo' ? 'selected' : ''}`}
              onClick={() => setMode('solo')}
            >
              <strong>单人观看</strong>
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
              先自己看，随时点「邀请一起看」让朋友接上当前视频。
            </p>
          ) : null}

          <button className="btn primary block" onClick={() => createRoom()} disabled={busy}>
            {busy ? '正在创建' : isPublic ? '创建公开房间' : mode === 'solo' ? '开始单人观看' : '创建房间'}
            {busy ? null : <Icon name="arrow-right" size={17} />}
          </button>

          <details className="join-by-link">
            <summary>已有邀请链接？加入房间</summary>
            <form onSubmit={joinRoom} className="form-stack join-first">
            <label className="field">
              <span>加入房间</span>
              <input
                className="input"
                value={roomId}
                onChange={(event) => setRoomId(event.target.value)}
                placeholder="6 位房间号或完整邀请链接"
                autoCapitalize="none"
                autoComplete="off"
                spellCheck={false}
              />
            </label>
            <label className="field">
              <span>房间密钥（可选）</span>
              <input
                className="input"
                value={roomKey}
                onChange={(event) => setRoomKey(event.target.value)}
                placeholder="使用邀请链接或加入公开房间时可留空"
                autoComplete="off"
                spellCheck={false}
              />
            </label>
            <button className="btn secondary block" type="submit">加入房间</button>
          </form>
          </details>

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
