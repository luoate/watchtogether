// Favorites tab: the account's saved videos, playable straight into the room.

import { memo, useMemo } from 'react';
import { Icon } from '../../icons.jsx';

function FavoritesPanel({
  active,
  favorites,
  queue,
  currentItem,
  onUseAsQueue,
  onPlay,
  onQueue,
  onRemove,
  onOpenDiscover,
}) {
  const inQueue = useMemo(() => new Set(queue.map(item => item.id)), [queue]);
  return (
    <section className="panel favorites-panel" aria-labelledby="favorites-title" hidden={!active}>
      <div className="panel-head">
        <h2 id="favorites-title">收藏</h2>
        <span className="meta">{favorites.length} 条 · 本账号</span>
      </div>
      {favorites.length ? (
        <>
          <div className="favorites-toolbar">
            <button
              type="button"
              className="btn primary"
              onClick={() => onUseAsQueue()}
              title="用收藏替换房间队列，并从最新收藏开始"
            >
              <Icon name="star" size={15} />
              用收藏当队列
            </button>
          </div>
          <ol className="recommend-list favorites-list">
            {favorites.map((item) => {
              const activeItem = currentItem?.id === item.id;
              return (
                <li key={item.id} className={`recommend-card${activeItem ? ' active' : ''}`}>
                  <button
                    type="button"
                    className="recommend-poster"
                    onClick={() => onPlay(item)}
                    title={`播放 @${item.handle || item.id}`}
                  >
                    {item.poster ? (
                      <img src={item.poster} alt="" loading="lazy" referrerPolicy="no-referrer" />
                    ) : (
                      <span className="recommend-poster-fallback"><Icon name="film" size={18} /></span>
                    )}
                  </button>
                  <div className="recommend-body">
                    <span className="recommend-source">{activeItem ? '正在播放' : '收藏'}</span>
                    <span className="recommend-title" title={item.text || item.id}>
                      @{item.handle || item.id}
                    </span>
                    {item.text ? <small className="recommend-text">{item.text}</small> : null}
                    <div className="recommend-buttons">
                      <button
                        type="button"
                        className="text-button"
                        onClick={() => onPlay(item)}
                        title="载入这条收藏并暂停，不会自动播放"
                      >
                        播放
                      </button>
                      <button
                        type="button"
                        className="text-button"
                        onClick={() => onQueue(item)}
                        disabled={inQueue.has(item.id)}
                        title="加到这个房间队列的末尾"
                      >
                        {inQueue.has(item.id) ? '已在队列' : '入队'}
                      </button>
                      <button
                        type="button"
                        className="text-button queue-remove"
                        onClick={() => onRemove(item.id)}
                        aria-label={`移除收藏 @${item.handle || item.id}`}
                      >
                        移除
                      </button>
                    </div>
                  </div>
                </li>
              );
            })}
          </ol>
        </>
      ) : (
        <div className="panel-empty">
          <p className="panel-note">播放视频时点播放器里的收藏，就会出现在这里，所有设备通用。</p>
          <button type="button" className="btn secondary" onClick={onOpenDiscover}>
            去发现视频
          </button>
        </div>
      )}
      {favorites.length ? (
        <p className="panel-note">
          “用收藏当队列”会用收藏列表替换房间队列，并加密同步给房间里的其他设备。
        </p>
      ) : null}
    </section>
  );
}

export default memo(FavoritesPanel);
