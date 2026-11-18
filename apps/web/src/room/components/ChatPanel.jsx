// Chat panel: the room's encrypted message list and its composer.

import { memo } from 'react';
import { Icon } from '../../icons.jsx';
import { formatClock } from '../../utils/time.js';

function ChatPanel({ active, messages, input, onInput, onSend, ownClientId, listRef, senderName }) {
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
      <form className="chat-form" onSubmit={onSend}>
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
