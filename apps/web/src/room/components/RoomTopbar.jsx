import React from 'react';
import { Brand, ThemeToggle } from '../../components/Chrome.jsx';
import { Icon } from '../../icons.jsx';
import { peerPlaybackLabel } from '../../sync-state.js';
import MembersMenu from './MembersMenu.jsx';

export default function RoomTopbar({
  roomId,
  roomInfo,
  isPublicRoom,
  isSoloRoom,
  stage,
  user,
  theme,
  onToggleTheme,
  onLogout,
  onDisconnect,
  membersMenuRef,
  membersOpen,
  onToggleMembers,
  people,
  capacity,
  ownClientId,
  peerStatusRef,
  serverNow,
  waitingForPeers,
  roomStatus,
  roomState,
  joinConnecting,
  onRetryConnection,
  agentConnected,
  onCopyInvite,
  onPlaybackOptions,
  stageMenuRef,
  stageMenuOpen,
  onToggleStageMenu,
  onCloseStageMenu,
}) {
  return (
    <header className="topbar">
      <div className="topbar-left">
        <Brand compact onNavigate={onDisconnect} />
        <span className="room-code" title={roomId ? '房间号' : '本机观看'}>{roomInfo?.name || roomId || '单人观看'}</span>
        {isPublicRoom ? (
          <span className="room-badge" title={roomInfo?.name || '公开房间'}>
            公开
          </span>
        ) : null}
        {isSoloRoom && roomId ? (
          <span className="room-badge" title="单人观看中">单人</span>
        ) : null}
        {roomId && <MembersMenu
          menuRef={membersMenuRef}
          open={membersOpen}
          onToggle={onToggleMembers}
          people={people}
          capacity={capacity}
          ownClientId={ownClientId}
          peerLabel={(person) => peerPlaybackLabel(peerStatusRef.current.get(person.clientId), serverNow(), person)}
        />}
      </div>
      <div className="topbar-right">
        {waitingForPeers && !isSoloRoom ? (
          <span className="room-state pending peer-sync-chip" title="正在等待所有设备缓冲到同一进度后同时开播">
            <span className="status-dot pending" />
            <span>等待同伴就绪</span>
          </span>
        ) : null}
        {roomId && <span
          className={`room-state ${roomStatus.tone}`}
          title="房间连接状态，不代表所有成员都已同步"
        >
          <span className={`status-dot ${roomStatus.tone === 'ready' ? 'on' : roomStatus.tone === 'error' ? 'off' : 'pending'}`} />
          <span>{roomStatus.label}</span>
        </span>}
        {roomState === 'reconnecting' || roomState === 'error' ? (
          <button type="button" className="text-button room-retry" onClick={onRetryConnection} disabled={joinConnecting}>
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
          onClick={onCopyInvite}
          disabled={isSoloRoom && user.id !== roomInfo?.ownerUserId}
          title={!roomId ? '分享邀请链接，朋友接受后一起看' : '邀请一起看'}
        >
          <Icon name="link" size={16} />
          <span>邀请一起看</span>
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
        <ThemeToggle theme={theme} onToggle={onToggleTheme} />
        {stage ? (
          // Narrow stage screens hide the account, theme and logout controls
          // above; this menu keeps them reachable inside the top capsule.
          <div className="menu-anchor stage-topbar-menu" ref={stageMenuRef}>
            <button
              type="button"
              className={`icon-button${stageMenuOpen ? ' active' : ''}`}
              onClick={onToggleStageMenu}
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
                  {onPlaybackOptions && <button type="button" role="menuitem" className="menu-item"
                    onClick={() => { onCloseStageMenu(); onPlaybackOptions(); }}>播放选项</button>}
                  <span className="menu-label">账户</span>
                  <a role="menuitem" href="/rooms" className="menu-item">房间列表</a>
                  <span className="menu-item menu-item-static">
                    <Icon name="users" size={15} />
                    <span>{user.displayName}{user.isComputer ? ' · 电脑端' : ''}</span>
                  </span>
                  <button
                    type="button"
                    role="menuitem"
                    className="menu-item"
                    onClick={() => { onCloseStageMenu(); onLogout(); }}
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
                    onClick={() => { onCloseStageMenu(); onToggleTheme(); }}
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
  );
}
