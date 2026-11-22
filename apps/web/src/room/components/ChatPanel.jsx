// Chat panel: the room's encrypted message list and its composer.
// A failed send keeps its text one click away: the composer's draft is kept,
// and a banner above the form offers a resend. Either action clears it.

import { memo } from 'react';
import { Icon } from '../../icons.jsx';
import { formatClock } from '../../utils/time.js';

function ChatPanel({ active, messages, input, onInput, onSend, failedText, onResend, ownClientId, listRef, senderName }) {
  return (
    <section className="panel chat-panel" aria-labelledby="chat-title" hidden={!active}>
      <div className="panel-head">
        <h2 id="chat-title">聊天</h2>
        <span className="meta">{messages.length ? `${messages.length} 条` : '加密'}</span>
      </div>
      <div className="chat-list" ref={listRef}>
        {messages.length === 0 ? <p className="panel-note">还没有消息</p> : null}
        {messages.map((message) => (
          <div
            className={`chat-row${message.senderId === ownClientId ? ' own' : ''}`}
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
      {failedText ? (
        <div className="chat-failed" role="alert">
          <span className="chat-failed-text">消息没有发出去：{failedText}</span>
          <button
            type="button"
            className="request-retry"
            onClick={(event) => onResend(event, failedText)}
          >
            重发
          </button>
          <button
            type="button"
            className="chat-failed-dismiss"
            aria-label="放弃这条消息"
            title="放弃这条消息"
            onClick={() => onInput('')}
          >
            <Icon name="x" size={14} />
          </button>
        </div>
      ) : null}
      <form className="chat-form" onSubmit={(event) => onSend(event)}>
        <input
          className="input"
          value={input}
          onChange={(event) => onInput(event.target.value)}
          placeholder="发送消息"
          maxLength={500}
        />
        <button className="icon-button" type="submit" aria-label="发送" title="发送">
          <Icon name="send" size={16} />
        </button>
      </form>
    </section>
  );
}

export default memo(ChatPanel);
