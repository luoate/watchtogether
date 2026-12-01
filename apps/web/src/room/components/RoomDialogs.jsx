import React from 'react';
import { MAX_FEED_BATCH } from '@wt/shared';
import { RoomDialog } from '../../RoomDialog.jsx';
import { Icon } from '../../icons.jsx';

export default function RoomDialogs({
  bulkOpen,
  bulkBusy,
  bulkLinks,
  onBulkLinksChange,
  onCloseBulk,
  onSubmitBulk,
  agentConnected,
  localSolo,
  dialogError,
  confirmation,
  confirmBusy,
  onCloseConfirmation,
  onConfirmAction,
}) {
  return (
    <>
      {bulkOpen ? (
        <RoomDialog title="批量加入队列" onClose={() => { if (!bulkBusy) onCloseBulk(); }}>
          <section>
            <div className="panel-head">
              <h2 id="bulk-title">批量加入队列</h2>
              <button
                type="button"
                className="icon-button"
                disabled={bulkBusy}
                onClick={onCloseBulk}
                aria-label="关闭"
              >
                <Icon name="x" size={16} />
              </button>
            </div>
            <label className="field">
              <span>每行一条完整视频链接，最多 {MAX_FEED_BATCH} 条</span>
              <textarea
                data-initial-focus
                className="input bulk-input"
                rows={4}
                value={bulkLinks}
                disabled={bulkBusy}
                onChange={(event) => onBulkLinksChange(event.target.value)}
                placeholder={'https://www.bilibili.com/video/…\nhttps://youtu.be/…'}
                spellCheck={false}
              />
            </label>
            {agentConnected || localSolo ? null : (
              <p className="panel-note">解析端离线，链接暂时无法解析；队列里已有的视频仍可播放。</p>
            )}
            {dialogError ? <p className="error" role="alert">{dialogError}</p> : null}
            <div className="bulk-actions">
              <button type="button" className="btn secondary" disabled={bulkBusy} onClick={onCloseBulk}>
                取消
              </button>
              <button
                type="button"
                className="btn primary"
                onClick={onSubmitBulk}
                disabled={bulkBusy || (!agentConnected && !localSolo) || !bulkLinks.trim()}
              >
                {bulkBusy ? '正在发送…' : '解析并加入'}
              </button>
            </div>
          </section>
        </RoomDialog>
      ) : null}

      {confirmation ? (
        <RoomDialog title={confirmation.title} onClose={() => { if (!confirmBusy) onCloseConfirmation(); }}>
          <h2>{confirmation.title}</h2>
          <p>{confirmation.message}</p>
          {dialogError ? <p className="error" role="alert">{dialogError}</p> : null}
          <p className="panel-note">确认前不会更改队列。若队列已变化，本次操作会取消。</p>
          <div className="bulk-actions">
            <button type="button" data-initial-focus className="btn secondary" disabled={confirmBusy} onClick={onCloseConfirmation}>取消</button>
            <button type="button" className="btn danger" disabled={confirmBusy} onClick={onConfirmAction}>{confirmBusy ? '正在发送…' : '确认操作'}</button>
          </div>
        </RoomDialog>
      ) : null}
    </>
  );
}
