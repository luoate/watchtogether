// Room management for owners: rename a public room or destroy it for everyone.

import { Icon } from '../../icons.jsx';

export default function ManagePanel({
  visible,
  isPublicRoom,
  roomName,
  manageName,
  onManageName,
  manageBusy,
  manageError,
  onRename,
  confirmDestroy,
  onConfirmDestroy,
  onDestroy,
}) {
  return (
    <section className="panel manage-panel" aria-labelledby="manage-title" hidden={!visible}>
      <div className="panel-head">
        <h2 id="manage-title">房间管理</h2>
        <span className="meta">房主</span>
      </div>
      {isPublicRoom ? (
        <form className="form-stack manage-form" onSubmit={onRename}>
          <label className="field">
            <span>公开名称</span>
            <input
              className="input"
              value={manageName}
              onChange={(event) => onManageName(event.target.value)}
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
              || manageName.trim() === (roomName || '')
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
              onClick={onDestroy}
              disabled={manageBusy}
            >
              {manageBusy ? '正在销毁' : '确认销毁'}
            </button>
            <button
              className="btn secondary"
              type="button"
              onClick={() => onConfirmDestroy(false)}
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
          onClick={() => onConfirmDestroy(true)}
        >
          <Icon name="trash" size={15} />
          销毁房间
        </button>
      )}
    </section>
  );
}
