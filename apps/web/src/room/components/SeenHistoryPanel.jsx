// Watched-history tab: this device's most recent 100 watched videos, paged.

import { memo, useMemo, useState } from 'react';
import { Icon } from '../../icons.jsx';
import { formatRelativeTime } from '../../utils/time.js';

const PAGE_SIZE = 10;

function SeenHistoryPanel({
  active,
  history,
  queue,
  currentItem,
  onPlay,
  onQueue,
  onClear,
}) {
  const [page, setPage] = useState(0);
  const inQueue = useMemo(() => new Set(queue.map(item => item.id)), [queue]);
  const pageCount = Math.max(1, Math.ceil(history.length / PAGE_SIZE));
  const safePage = Math.min(page, pageCount - 1);
  const start = safePage * PAGE_SIZE;
  const visible = history.slice(start, start + PAGE_SIZE);

  return (
    <section className="panel seen-panel" aria-labelledby="seen-title" hidden={!active}>
      <div className="panel-head">
        <h2 id="seen-title">看过</h2>
        <span className="meta">{history.length ? `${history.length} 条 · 本机` : '本机'}</span>
        {history.length ? (
          <button
            type="button"
            className="text-button queue-remove seen-clear"
            onClick={onClear}
          >
            清空
          </button>
        ) : null}
      </div>
      {history.length ? (
        <>
          <ol className="recommend-list seen-list">
            {visible.map((item) => {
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
                    <span className="recommend-source">
                      {activeItem ? '正在播放' : `${formatRelativeTime(item.seenAt)}看过`}
                    </span>
                    <span className="recommend-title" title={item.text || item.id}>
                      @{item.handle || item.id}
                    </span>
                    {item.text ? <small className="recommend-text">{item.text}</small> : null}
                    <div className="recommend-buttons">
                      <button
                        type="button"
                        className="text-button"
                        onClick={() => onPlay(item)}
                        title="载入这条视频并暂停，不会自动播放"
                      >
                        播放
                      </button>
                      <button
                        type="button"
                        className="text-button"
                        onClick={() => onQueue(item)}
                        disabled={inQueue.has(item.id)}
                      >
                        {inQueue.has(item.id) ? '已在队列' : '入队'}
                      </button>
                    </div>
                  </div>
                </li>
              );
            })}
          </ol>
          {pageCount > 1 ? (
            <div className="seen-pager">
              <button
                type="button"
                className="btn secondary"
                onClick={() => setPage(Math.max(0, safePage - 1))}
                disabled={safePage <= 0}
              >
                上一页
              </button>
              <span className="meta">{safePage + 1} / {pageCount}</span>
              <button
                type="button"
                className="btn secondary"
                onClick={() => setPage(Math.min(pageCount - 1, safePage + 1))}
                disabled={safePage >= pageCount - 1}
              >
                下一页
              </button>
            </div>
          ) : null}
        </>
      ) : (
        <p className="panel-note">看完一条视频后这里会留下记录，最多 100 条。</p>
      )}
    </section>
  );
}

export default memo(SeenHistoryPanel);
