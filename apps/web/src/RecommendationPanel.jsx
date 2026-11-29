import React, { memo } from 'react';
import { Icon } from './icons.jsx';
import { RECOMMEND_AUTO_LIMIT, followKey, recommendationSourceLabel } from '@wt/shared';

// One shared candidate batch. Nothing here touches the queue or playback by
// itself: every action is an explicit click and is broadcast to the room.
function RecommendationPanelView({
  state,
  agentConnected,
  currentId,
  queueIds,
  onRefresh,
  onAccept,
  onAcceptAll,
  onReject,
  onToggleAuto,
  followHandles,
  onToggleFollow,
}) {
  const busy = state.status === 'loading';
  const defaultMode = ['mixed', 'similar', 'explore'].includes(state.settings?.defaultRecommendMode)
    ? state.settings.defaultRecommendMode
    : 'mixed';
  const items = Array.isArray(state.items) ? state.items : [];
  const pending = items.filter(item => !queueIds.has(item.id));
  const failureNote = state.failures?.length
    ? `部分来源未返回：${state.failures.map(failure => failure.message).filter(Boolean).join('；')}`
    : '';

  return (
    <div className="recommend-block">
      <div className="recommend-head">
        <span className="meta">随机推荐</span>
        <div className="recommend-refresh">
          <button
            type="button"
            className="text-button"
            onClick={() => onRefresh(defaultMode)}
            disabled={!agentConnected || busy}
            title="按账号默认偏好抽一批新的候选"
          >
            <Icon name="shuffle" size={13} />
            {busy ? '正在找' : '换一批'}
          </button>
          <button
            type="button"
            className="text-button"
            onClick={() => onRefresh('similar')}
            disabled={!agentConnected || busy || !currentId}
            title={currentId ? '围绕当前视频多找一些相似内容' : '先播放一条视频'}
          >
            更多相似
          </button>
          <button
            type="button"
            className="text-button"
            onClick={() => onRefresh('explore')}
            disabled={!agentConnected || busy}
            title="这批更偏探索，不围着当前兴趣转"
          >
            换口味
          </button>
          <button
            type="button"
            className="text-button"
            onClick={onAcceptAll}
            disabled={!agentConnected || busy || !pending.length}
            title={pending.length
              ? `把 ${pending.length} 条尚未入列的候选一起加到队尾`
              : '这批候选都已在队列里'}
          >
            全部入列
          </button>
        </div>
      </div>

      <label className="recommend-auto">
        <input
          type="checkbox"
          checked={Boolean(state.autoRefill)}
          onChange={(event) => onToggleAuto?.(event.target.checked)}
          disabled={!agentConnected}
        />
        <span>自动续播（余 ≤ {state.settings?.autoQueueThreshold ?? 4} 条时自动补充）</span>
      </label>

      <div className="recommend-status" role="status">
        {state.status === 'loading' ? '正在随机找一批…' : null}
        {state.status === 'error' ? (state.message || '推荐请求失败') : null}
        {state.status === 'empty' ? (state.message || '这批没有新的可播放视频，换一批试试') : null}
        {state.status === 'ready' ? `${items.length} 条候选 · 点卡片加入` : null}
        {state.status === 'idle' ? '点「换一批」随机发现。' : null}
      </div>

      {items.length ? (
        <ol className="recommend-list">
          {items.map((item) => {
            const inQueue = queueIds.has(item.id);
            const followed = Boolean(item.handle || item.channelId)
              && Boolean(followHandles?.has(followKey(item)));
            return (
              <li className="recommend-card" key={item.id}>
                <button
                  type="button"
                  className="recommend-poster"
                  onClick={() => onAccept(item, 'next')}
                  disabled={inQueue}
                  title={inQueue ? '已在队列中' : '排到下一条并暂停，不会自动播放'}
                >
                  {item.poster ? (
                    <img src={item.poster} alt="" loading="lazy" referrerPolicy="no-referrer" />
                  ) : (
                    <span className="recommend-poster-fallback"><Icon name="film" size={18} /></span>
                  )}
                </button>
                <div className="recommend-body">
                  <span className="recommend-source">{recommendationSourceLabel(item.recommendSource)}</span>
                  <span className="recommend-title" title={item.text || item.id}>
                    @{item.handle || item.id}
                  </span>
                  {item.text ? <small className="recommend-text">{item.text}</small> : null}
                  <div className="recommend-buttons">
                    <button
                      type="button"
                      className="text-button"
                      onClick={() => onAccept(item, 'tail')}
                      disabled={inQueue}
                    >
                      {inQueue ? '已在队列' : '加入队列'}
                    </button>
                    <button
                      type="button"
                      className="text-button"
                      onClick={() => onAccept(item, 'next')}
                      disabled={inQueue}
                    >
                      排到下一条
                    </button>
                    {item.handle ? (
                      <button
                        type="button"
                        className={`text-button follow-author-toggle${followed ? ' active' : ''}`}
                        onClick={() => onToggleFollow(item)}
                        aria-pressed={followed}
                        title={followed ? `取消关注 @${item.handle}` : `关注 @${item.handle}，之后在“关注”里看新视频`}
                      >
                        <Icon name={followed ? 'user-check' : 'user-plus'} size={13} />
                        {followed ? '已关注' : '关注'}
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className="text-button queue-remove"
                      onClick={() => onReject(item)}
                    >
                      不感兴趣
                    </button>
                  </div>
                </div>
              </li>
            );
          })}
        </ol>
      ) : null}

      {failureNote ? <p className="recommend-failures">{failureNote}</p> : null}
    </div>
  );
}

export const RecommendationPanel = memo(RecommendationPanelView);
