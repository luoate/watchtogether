// Settings tab: the account library's sync state and its manual refresh.

import { Icon } from '../../icons.jsx';

export default function SettingsPanel({
  active,
  libraryState,
  libraryError,
  libraryBusy,
  stateLabel,
  syncedLabel,
  onSyncNow,
}) {
  return (
    <section className="panel settings-panel" aria-labelledby="settings-title" hidden={!active}>
      <div className="panel-head">
        <h2 id="settings-title">设置</h2>
        <span className="meta">本房间</span>
      </div>
      <details className="settings-group" open>
        <summary>
          高级 · 资料同步
          <span className={`library-badge ${libraryState}`}>{stateLabel()}</span>
        </summary>
        <p className="panel-note">
          收藏和关键词按钮属于当前账号，加密保存在云端，所有设备通用。
          为了换设备免手动解锁，使用的是内置固定密钥；它只能防止直接翻看数据库，
          不能防住拿到本站代码的人。
        </p>

        {libraryState === 'ready' ? (
          <>
            <div className="library-synced">
              <span className="meta">
                {syncedLabel() ? `上次同步 ${syncedLabel()}` : '等待第一次同步'}
              </span>
              <button type="button" className="text-button" onClick={onSyncNow} disabled={libraryBusy}>
                <Icon name="refresh" size={14} />
                立即同步
              </button>
            </div>
            {libraryError ? <p className="error" role="alert">{libraryError}</p> : null}
          </>
        ) : (
          <>
            {libraryState === 'syncing' || libraryState === 'idle' ? (
              <p className="panel-note">正在从云端读取…</p>
            ) : null}
            {libraryError ? <p className="error" role="alert">{libraryError}</p> : null}
            {libraryState === 'error' ? (
              <div className="library-actions">
                <button type="button" className="btn secondary" onClick={onSyncNow} disabled={libraryBusy}>
                  <Icon name="refresh" size={15} />
                  重试
                </button>
              </div>
            ) : null}
          </>
        )}
      </details>
      <a className="text-button" href="/rooms">房间列表与邀请入口</a>
    </section>
  );
}
