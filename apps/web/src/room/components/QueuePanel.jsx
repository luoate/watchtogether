// Queue under the player: the current queue strip, edit mode with its
// reorder/remove controls, and the per-item favorite toggle.

import { memo, useEffect, useRef, useState } from 'react';
import { followKey } from '@wt/shared';
import { Icon } from '../../icons.jsx';

function QueuePanel({
  queue,
  queueCursor,
  isSoloRoom,
  managing,
  sheetOpen = false, feed = false, connected = true,
  favoriteIds,
  followHandles,
  onToggleManaging,
  onBulkOpen,
  onJump,
  onManage,
  onToggleFavorite,
  onToggleFollowAuthor,
}) {
  const [inspectedId, setInspectedId] = useState('');
  const inspected = queue.find(item => item.id === inspectedId);
  const activeChipRef = useRef(null);

  useEffect(() => {
    if (managing || queueCursor < 0) return;
    activeChipRef.current?.scrollIntoView({
      block: 'nearest',
      inline: 'center',
      behavior: 'smooth',
    });
  }, [queueCursor, managing, sheetOpen]);

  return (
    <div className="queue-block">
      <div className="queue-head">
        <span className="queue-title">
          队列
          <span className="mono">{queue.length ? `${queueCursor + 1}/${queue.length}` : '0/0'}</span>
        </span>
        <div className="queue-actions">
          {queue.length > 6 && !managing ? (
            <button
              type="button"
              className="text-button queue-locate"
              onClick={() => activeChipRef.current?.scrollIntoView({
                block: 'nearest',
                inline: 'center',
                behavior: 'smooth',
              })}
              title="定位到当前播放条目"
            >
              定位当前
            </button>
          ) : null}
          <button
            type="button"
            className="text-button queue-recommend"
            onClick={onBulkOpen}
            title="批量粘贴视频链接加入队列"
          >
            <Icon name="film" size={14} />
            批量加入
          </button>
          <button type="button" className="text-button queue-manage-action" onClick={onToggleManaging} aria-expanded={managing}>
            {managing ? '完成管理' : '管理队列'}
          </button>
        </div>
      </div>
      {managing ? (
        <div className="queue-manager">
          <div className="queue-manager-toolbar">
            <span className="meta">{isSoloRoom ? '修改会应用到本房间队列' : '修改会同步到房间所有设备'}</span>
            <button type="button" className="text-button" disabled={queueCursor <= 0} onClick={() => onManage('clear-played')}>清理前面的条目</button>
            <button type="button" className="text-button" disabled={queueCursor >= queue.length - 1} onClick={() => onManage('clear-pending')}>清空待播</button>
          </div>
          <ol className="queue-manager-list">
            {queue.map((item, index) => (
              <li key={item.id} className={`queue-manager-row${index === queueCursor ? ' active' : ''}${index < queueCursor ? ' played' : ''}`}>
                <button type="button" className="queue-manager-title" onClick={() => onJump(index)} title={item.text || item.id}>
                  <span className="mono">{index + 1}</span>
                  <span>@{item.handle || item.id}<small>{index === queueCursor ? '当前播放' : index < queueCursor ? '已播' : item.text || item.id}</small></span>
                </button>
                <div className="queue-manager-buttons">
                  {(!item.platform || ['x', 'youtube'].includes(item.platform)) && (item.handle || item.channelId) ? (() => {
                    const followed = followHandles?.has(followKey(item));
                    return (
                      <button
                        type="button"
                        className={`text-button follow-author-toggle${followed ? ' active' : ''}`}
                        onClick={() => onToggleFollowAuthor(item)}
                        aria-pressed={followed}
                        title={followed ? `取消关注 @${item.handle}` : `关注 @${item.handle}`}
                      >
                        <Icon name={followed ? 'user-check' : 'user-plus'} size={13} />
                        {followed ? '已关注' : '关注'}
                      </button>
                    );
                  })() : null}
                  <button
                    type="button"
                    className={`text-button favorite-toggle${favoriteIds.has(item.id) ? ' active' : ''}`}
                    onClick={() => onToggleFavorite(item)}
                    aria-pressed={favoriteIds.has(item.id)}
                    title={favoriteIds.has(item.id) ? '取消收藏' : '收藏这条视频'}
                  >
                    <Icon name="star" size={13} fill={favoriteIds.has(item.id) ? 'currentColor' : 'none'} />
                    {favoriteIds.has(item.id) ? '已收藏' : '收藏'}
                  </button>
                  <button type="button" className="text-button" disabled={index === queueCursor || index === queueCursor + 1} onClick={() => onManage('next', item.id)}>设为下一条</button>
                  <button type="button" className="text-button" disabled={index === queueCursor || index === queue.length - 1} onClick={() => onManage('tail', item.id)}>移至队尾</button>
                  <button type="button" className="text-button" disabled={index === 0} onClick={() => onManage('up', item.id)} aria-label={`上移第 ${index + 1} 条`}>上移</button>
                  <button type="button" className="text-button" disabled={index === queue.length - 1} onClick={() => onManage('down', item.id)} aria-label={`下移第 ${index + 1} 条`}>下移</button>
                  <button type="button" className="text-button queue-remove" onClick={() => onManage('remove', item.id)} aria-label={`删除第 ${index + 1} 条`}>删除</button>
                </div>
              </li>
            ))}
          </ol>
        </div>
      ) : null}
      {feed && !managing && inspected && <div className="feed-queue-detail">
        <strong>@{inspected.handle || inspected.id}</strong><p>{inspected.text}</p>
        <button type="button" className="btn secondary" disabled={!connected || inspected === queue[queueCursor]}
          onClick={() => onJump(queue.indexOf(inspected))}>
          {inspected === queue[queueCursor] ? '正在看' : isSoloRoom ? '播放这条' : '全房播放'}
        </button>
      </div>}
      {queue.length > 0 ? (
        <div className="queue-strip">
          {queue.map((item, index) => (
            <button
              type="button"
              key={item.id}
              ref={index === queueCursor ? activeChipRef : null}
              className={`queue-chip${index === queueCursor ? ' active' : ''}${index < queueCursor ? ' is-played' : ''}`}
              onClick={() => feed ? setInspectedId(item.id) : onJump(index)}
              title={feed ? item.text || item.id : `${index < queueCursor ? '已播，回看' : '载入收藏（暂停等待播放）'}：${item.text || item.id}`}
              aria-label={`${feed ? '查看条目' : index < queueCursor ? '回看' : '载入收藏'} @${item.handle || item.id}`}
            >
              <span className="queue-index">{index < queueCursor ? '✓' : String(index + 1).padStart(2, '0')}</span>
              {feed && <small>{index < queueCursor ? '已播' : index === queueCursor ? '正在看' : '待播'}</small>}
              <span className="queue-handle">@{item.handle || item.id}</span>
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

// Row of keyword shortcuts under the queue: one tap searches and queues.
function TopicStripView({ topics, agentConnected, searchBusy, onSearchTopic }) {
  if (!topics.length) return null;
  return (
    <div className="queue-topics">
      <span className="queue-title">关键词</span>
      <div className="topic-chips">
        {topics.map((topic) => (
          <span key={topic} className="topic-chip">
            <button
              type="button"
              className="topic-search"
              onClick={() => onSearchTopic(topic)}
              disabled={!agentConnected || searchBusy}
              title={`搜索“${topic}”并把结果加入队列`}
            >
              <Icon name="search" size={13} />
              {topic}
            </button>
          </span>
        ))}
      </div>
    </div>
  );
}

export default memo(QueuePanel);
export const TopicStrip = memo(TopicStripView);
