import React from 'react';
import { ROOM_CAPACITY } from '@wt/shared';
import { AGENT_URL, SERVER_URL } from '../../config.js';
import { Icon } from '../../icons.jsx';
import { Brand, ThemeToggle } from '../../components/Chrome.jsx';

// Pre-join, loading, key-entry, and room-closed screens for Room.
export default function RoomGate({
  roomId,
  roomKey,
  roomInfo,
  roomInfoState,
  roomClosed,
  joined,
  isPublicRoom,
  isSoloRoom,
  user,
  theme,
  onToggleTheme,
  onLogout,
  manualKey,
  onManualKeyChange,
  useManualKey,
  keyError,
  keyReady,
  joinConnecting,
  joinRoom,
  roomState,
  toastMessage,
  retryRoomConnection,
  onRetryRoomInfo,
}) {
  if (!roomKey && roomInfoState === 'loading') {
    return (
      <div className="gate">
        <header className="entry-top">
          <Brand />
          <ThemeToggle theme={theme} onToggle={onToggleTheme} />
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
          <ThemeToggle theme={theme} onToggle={onToggleTheme} />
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
                  onChange={(event) => onManualKeyChange(event.target.value)}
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
                onClick={onRetryRoomInfo}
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
          <ThemeToggle theme={theme} onToggle={onToggleTheme} />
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
          <ThemeToggle theme={theme} onToggle={onToggleTheme} />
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
                      onChange={(event) => onManualKeyChange(event.target.value)}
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

  return null;
}
