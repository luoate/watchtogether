import React, { memo } from 'react';
import { Icon } from './icons.jsx';
import AuthorAction from './room/components/AuthorAction.jsx';
import { followKey, recommendationSourceLabel, SITE_NAMES } from '@wt/shared';

// One shared candidate batch. Nothing here touches the queue or playback by
// itself: every action is an explicit click and is broadcast to the room.
function RecommendationPanelView({
  state,
  platform,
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
  const busy = Boolean(state.pendingOrigin) || state.status === 'loading';
  const defaultMode = ['mixed', 'similar', 'explore'].includes(state.settings?.defaultRecommendMode)
    ? state.settings.defaultRecommendMode
    : 'mixed';
  const items = Array.isArray(state.items) ? state.items : [];
  const pending = items.filter(item => !queueIds.has(item.id));
  const statusText = {
    initial: '正在获取首批视频…',
    auto: '正在为待播队列补充视频…',
    quick: '正在查找下一条探索视频…',
    manual: '正在找推荐视频…',
  }[state.pendingOrigin] || {
    loading: '正在找推荐视频…',
    error: state.message || '推荐请求失败',
    empty: state.message || '这批没有新的可播放视频，换一批试试',
    ready: `${items.length} 条候选 · 选择要加入待播的视频`,
    idle: '点「换一批」获取推荐。',
  }[state.status];
  const failureNote = state.failures?.length
    ? `部分来源未返回：${state.failures.map(failure => failure.message).filter(Boolean).join('；')}`
    : '';

  return (
    <div className="recommend-block">
      <div className="recommend-head">
        <span className="meta">视频推荐</span>
        <div className="recommend-refresh">
          {state.settings?.accountHomeSites?.includes(platform) && (
            <button type="button" className="text-button" disabled={!agentConnected || busy}
              onClick={() => onRefresh('account')} title={'读取已配对电脑上的' + SITE_NAMES[platform] + '账号首页'}>
              账号首页推荐
            </button>
          )}
          <button
            type="button"
            className="text-button"
            onClick={() => onRefresh(defaultMode)}
            disabled={!agentConnected || busy}
            title="按默认推荐模式找一批视频"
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

      {onToggleAuto && <label className="recommend-auto">
        <input
          type="checkbox"
          checked={Boolean(state.autoRefill)}
          onChange={(event) => onToggleAuto?.(event.target.checked)}
          disabled={!agentConnected}
        />
        <span>自动续播（余 ≤ {state.settings?.autoQueueThreshold ?? 4} 条时自动补充）</span>
      </label>}

      <div className="recommend-status" role="status">{statusText}</div>

      {items.length ? (
        <ol className="recommend-list">
          {items.map((item) => {
            const inQueue = queueIds.has(item.id);
            const followed = Boolean(item.handle || item.channelId)
              && Boolean(followHandles?.has(followKey(item)));
            return (
              <li className="recommend-card" key={item.id}>
                <div className="recommend-poster">
                  {item.poster ? (
                    <img src={item.poster} alt="" loading="lazy" referrerPolicy="no-referrer" />
                  ) : (
                    <span className="recommend-poster-fallback"><Icon name="film" size={18} /></span>
                  )}
                </div>
                <div className="recommend-body">
                  <span className="recommend-source">{recommendationSourceLabel(item.recommendSource, item.platform)}</span>
                  <span className="recommend-title" title={item.text || item.id}>
                    {item.handle ? '@' + item.handle : item.text || item.id}
                  </span>
                  {item.handle && item.text ? <small className="recommend-text">{item.text}</small> : null}
                  <div className="recommend-buttons">
                    <button
                      type="button"
                      className="text-button"
                      onClick={() => onAccept(item, 'tail')}
                      disabled={inQueue}
                    >
                      {inQueue ? '已在队列' : '加入待播'}
                    </button>
                    <AuthorAction item={item} followed={followed} onToggle={onToggleFollow} className="text-button follow-author-toggle" />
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
