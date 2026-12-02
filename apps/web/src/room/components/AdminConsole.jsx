// Computer account dashboard for live rooms and users.

import { Icon } from '../../icons.jsx';
import { ROOM_MODE_LABEL } from '../constants.js';
import { formatRelativeTime } from '../../utils/time.js';

export default function AdminConsole({ admin }) {
  const {
    computerOnline,
    computerError,
    adminRooms,
    adminRoomDestroying,
    adminRoomDestroyConfirm,
    setAdminRoomDestroyConfirm,
    destroyAdminRoom,
    adminUsers,
    newUsername,
    setNewUsername,
    createManagedUser,
    userCreateBusy,
    userCreateError,
    userDeleteError,
    userDeleteBusy,
    userDeleteConfirm,
    setUserDeleteConfirm,
    deleteManagedUser,
    computerKeyId,
  } = admin;

  return (
    <section className="entry-card" aria-labelledby="computer-card-title">
      <div className="entry-card-head">
        <h2 id="computer-card-title">电脑端</h2>
        <span className="meta">{computerOnline ? '在线' : '离线'}</span>
      </div>

      <p className="entry-note">
        <Icon name="monitor" size={14} />
        在运行解析服务的电脑上执行 <code>wt-daemon init</code> 完成首次配对，再用 <code>wt-daemon start</code> 启动。已配对的电脑只需启动服务，不用重新初始化；在线解析不占观看席位。
      </p>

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
          <p className="panel-note">还没有房间。</p>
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
        房间密钥在房主浏览器里包装后交给服务器，电脑端本地解包；服务器看不到密钥。
        {computerKeyId ? <> 当前公钥 <code>{computerKeyId}</code></> : null}
      </p>
    </section>
  );
}
