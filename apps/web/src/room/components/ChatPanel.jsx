import { memo, useRef, useState } from 'react';
import { Icon } from '../../icons.jsx';
import { formatClock, formatTime } from '../../utils/time.js';

function markerTime(marker) {
  return formatTime(marker.positionMs / 1000);
}

function ChatPanel({ active, messages, onSend, onCaptureMarker, onJumpToMarker,
  currentItemId, connected, solo, ownClientId, listRef, senderName }) {
  const [input, setInput] = useState('');
  const [marker, setMarker] = useState(null);
  const [failed, setFailed] = useState([]);
  const [sending, setSending] = useState(false);
  const nextId = useRef(0);

  async function deliver(draft) {
    setSending(true);
    try {
      const result = await onSend(draft.message);
      if (result.ok) {
        setFailed(list => list.filter(entry => entry.id !== draft.id));
        return;
      }
      setFailed(list => [...list.filter(entry => entry.id !== draft.id), draft]);
    } finally {
      setSending(false);
    }
  }

  function submit(event) {
    event.preventDefault();
    if (sending || (!input.trim() && !marker)) return;
    // Plain text also gives older clients a readable timestamp.
    const text = input.trim() || `[${markerTime(marker)}]`;
    const message = marker ? { text, marker } : { text };
    setInput('');
    setMarker(null);
    void deliver({ id: ++nextId.current, message });
  }

  return (
    <section className="panel chat-panel" aria-labelledby="chat-title" hidden={!active}>
      <div className="panel-head">
        <h2 id="chat-title">聊天</h2>
        <span className="meta">{messages.length ? `${messages.length} 条` : '加密'}</span>
      </div>
      <div className="chat-list" ref={listRef}>
        {messages.length === 0 ? <p className="panel-note">还没有消息</p> : null}
        {messages.map((message) => {
          const mark = message.marker;
          const sameItem = mark && mark.itemId === currentItemId;
          const action = sameItem ? (solo ? '跳到' : '全房跳到') : '其他视频';
          return (
            <div className={`chat-row${message.senderId === ownClientId ? ' own' : ''}`} key={message.key}>
              <div className="chat-meta">
                <strong>{senderName(message.senderId)}</strong>
                <time>{formatClock(message.at)}</time>
              </div>
              {mark && (
                <button type="button" className="text-button chat-marker" disabled={!sameItem || !connected}
                  title={!sameItem ? '播放这条视频时可跳转' : !connected ? '房间重新连接后可跳转' : undefined}
                  onClick={() => onJumpToMarker(mark)}>
                  {action} {markerTime(mark)}
                </button>
              )}
              {(!mark || message.text !== `[${markerTime(mark)}]`) && <p>{message.text}</p>}
            </div>
          );
        })}
      </div>
      {failed.map(draft => (
        <div className="chat-failed" role="alert" key={draft.id}>
          <span className="chat-failed-text">消息没有发出去：{draft.message.text}</span>
          <button type="button" className="request-retry" disabled={sending} onClick={() => deliver(draft)}>重发</button>
          <button type="button" className="chat-failed-dismiss" disabled={sending} aria-label="放弃这条消息"
            onClick={() => setFailed(list => list.filter(entry => entry.id !== draft.id))}>
            <Icon name="x" size={14} />
          </button>
        </div>
      ))}
      {(currentItemId || marker) && (
        <button type="button" className="text-button chat-attach" aria-pressed={Boolean(marker)}
          onClick={() => setMarker(marker ? null : onCaptureMarker())}>
          {marker ? `移除${marker.itemId === currentItemId ? '' : '其他视频'}时间点 ${markerTime(marker)}` : '附上当前时间点'}
        </button>
      )}
      <form className="chat-form" onSubmit={submit}>
        <input className="input" aria-label="聊天消息" value={input} onChange={event => setInput(event.target.value)}
          placeholder={marker ? '补充说明（可选）' : '发送消息'} maxLength={500} />
        <button className="icon-button" type="submit" disabled={sending || (!input.trim() && !marker)} aria-label="发送" title="发送">
          <Icon name="send" size={16} />
        </button>
      </form>
    </section>
  );
}

export default memo(ChatPanel);
