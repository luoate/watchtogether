// Follows tab: followed X authors, one page of their newest videos each, and
// the manual add / direct-extension setup that keeps the list out of room
// messages. A card is a preview; enqueueing puts the video right after what is
// playing, so follow videos never interrupt the current one.

import { memo, useState } from 'react';
import { Icon } from '../../icons.jsx';
import { formatRelativeTime } from '../../utils/time.js';

const PREVIEW_COUNT = 1;

// X videos have no title field, so the first line of the post is the card title
// and the remaining lines are its description.
function titleOf(item) {
  const line = String(item?.text || '')
    .split('\n')
    .map((part) => part.trim())
    .find(Boolean);
  if (line) return line;
  return item?.handle ? `@${item.handle} 的视频` : 'X 视频';
}

function bodyOf(item) {
  const text = String(item?.text || '');
  const at = text.indexOf('\n');
  return at >= 0 ? text.slice(at + 1).trim() : '';
}

function FollowsPanel({
  active,
  follows,
  feed,
  busy,
  busyKey,
  error,
  notice,
  extensionId,
  bridgeAvailable,
  agentOnline,
  queuedIds,
  onConnectExtension,
  onAdd,
  onRemove,
  onRefreshAuthor,
  onQueueItems,
  onOpenDiscover,
}) {
  const [handleDraft, setHandleDraft] = useState('');
  const [extensionDraft, setExtensionDraft] = useState('');
  const [expanded, setExpanded] = useState({});
  const [onlyKey, setOnlyKey] = useState('');
  const connected = Boolean(extensionId) && bridgeAvailable;
  // An unfollowed author must not leave the panel looking empty.
  const activeOnlyKey = follows.some((entry) => entry.handle.toLowerCase() === onlyKey)
    ? onlyKey
    : '';
  const shownFollows = activeOnlyKey
    ? follows.filter((entry) => entry.handle.toLowerCase() === activeOnlyKey)
    : follows;

  function submitFollow(event) {
    event.preventDefault();
    if (onAdd(handleDraft)) setHandleDraft('');
  }

  function submitExtension(event) {
    event.preventDefault();
    if (onConnectExtension(extensionDraft)?.ok) setExtensionDraft('');
  }

  function toggleExpanded(key) {
    setExpanded((current) => ({ ...current, [key]: !current[key] }));
  }

  return (
    <section className="panel follows-panel" aria-labelledby="follows-title" hidden={!active}>
      <div className="panel-head">
        <h2 id="follows-title">关注</h2>
        <span className="meta">
          {activeOnlyKey
            ? `只看 @${activeOnlyKey}`
            : `${follows.length} 位 · 本账号`}
        </span>
      </div>

      <form className="follows-add" onSubmit={submitFollow}>
        <label className="field">
          <span>关注作者</span>
          <input
            className="input"
            value={handleDraft}
            onChange={(event) => setHandleDraft(event.target.value)}
            placeholder="@handle 或 x.com 主页链接"
            spellCheck={false}
            autoComplete="off"
          />
        </label>
        <button type="submit" className="btn secondary" disabled={!handleDraft.trim()}>
          <Icon name="user-plus" size={15} />
          关注
        </button>
      </form>

      {!connected && bridgeAvailable ? (
        <form className="follows-connect" onSubmit={submitExtension}>
          <label className="field">
            <span>浏览器扩展 ID</span>
            <input
              className="input"
              value={extensionDraft}
              onChange={(event) => setExtensionDraft(event.target.value)}
              placeholder="在 chrome://extensions 里复制本扩展 ID"
              spellCheck={false}
              autoComplete="off"
            />
          </label>
          <button type="submit" className="btn secondary" disabled={!extensionDraft.trim()}>
            连接
          </button>
        </form>
      ) : null}
      {!connected ? (
        <p className="panel-note">
          {agentOnline
            ? '这台设备不直接读取 X。点某位作者的“刷新”后，请求会经房间加密发给在线的电脑，由它读取该作者的视频再加密送回；最新十条同时写进账号加密库。'
            : bridgeAvailable
              ? '填写扩展 ID 后，关注更新会直接从本机扩展读取，不经过房间。'
              : '手机也能刷新：请求会经房间加密发给在线的电脑，由它读取 X 后加密送回。电脑不在线时，这里显示账号加密库里上一次刷新的最新十条。'}
        </p>
      ) : null}

      {error ? <p className="form-error" role="alert">{error}</p> : null}
      {notice ? <p className="panel-note" role="status">{notice}</p> : null}

      {follows.length ? (
        <ul className="follows-list">
          {shownFollows.map((entry) => {
            const key = entry.handle.toLowerCase();
            const state = feed[key];
            const items = state?.items || [];
            const open = expanded[key] === true;
            const shown = open ? items : items.slice(0, PREVIEW_COUNT);
            const busyHere = busyKey === key;
            const pendingCount = items.filter((item) => !queuedIds.has(item.id)).length;
            return (
              <li key={key} className="follow-card">
                <div className="follow-card-head">
                  <span className="follow-avatar" aria-hidden="true">
                    {entry.avatar ? (
                      <img src={entry.avatar} alt="" loading="lazy" referrerPolicy="no-referrer" />
                    ) : (
                      entry.handle.slice(0, 1).toUpperCase()
                    )}
                  </span>
                  <div className="follow-body">
                    <div className="follow-head">
                      <strong>@{entry.handle}</strong>
                      {entry.name ? <small className="follow-name">{entry.name}</small> : null}
                      <button
                        type="button"
                        className={`text-button follow-only${activeOnlyKey === key ? ' active' : ''}`}
                        onClick={() => setOnlyKey(activeOnlyKey === key ? '' : key)}
                        title={activeOnlyKey === key ? '显示全部关注' : `只看 @${entry.handle}`}
                      >
                        {activeOnlyKey === key ? '显示全部' : '只看'}
                      </button>
                    </div>
                    <span className="follow-meta">
                      {state
                        ? `${formatRelativeTime(state.checkedAt)}刷新${state.batch > 1 ? ` · 第 ${state.batch} 批` : ''} · ${items.length} 条`
                        : entry.lastCheckedAt
                          ? `上次 ${formatRelativeTime(entry.lastCheckedAt)} · 本轮未刷新`
                          : '尚未刷新 · 点刷新取最新十条'}
                    </span>
                    <div className="recommend-buttons">
                      <button
                        type="button"
                        className="btn secondary follow-refresh"
                        onClick={() => onRefreshAuthor(entry.handle)}
                        disabled={busy}
                        title={connected
                          ? '通过本机扩展读取这位作者的视频'
                          : agentOnline
                            ? '经房间请在线电脑读取这位作者的视频'
                            : '刷新需要一台装有扩展且在线的电脑'}
                      >
                        <Icon name="refresh" size={14} />
                        {busyHere ? '刷新中…' : '刷新'}
                      </button>
                      <button
                        type="button"
                        className="text-button"
                        onClick={() => onQueueItems(items)}
                        disabled={busy || !pendingCount}
                        title="把这批视频依次排到当前视频之后"
                      >
                        {items.length ? (pendingCount ? `这 ${pendingCount} 条入队` : '已全部入队') : '暂无视频'}
                      </button>
                      <button
                        type="button"
                        className="text-button queue-remove"
                        onClick={() => onRemove(entry.handle)}
                        aria-label={`取消关注 @${entry.handle}`}
                      >
                        取消关注
                      </button>
                    </div>
                  </div>
                </div>

                {items.length ? (
                  <ul className="recommend-list follow-preview">
                    {shown.map((item) => {
                      const queued = queuedIds.has(item.id);
                      const title = titleOf(item);
                      const body = bodyOf(item);
                      return (
                        <li key={item.id} className={`recommend-card${queued ? ' active' : ''}`}>
                          <button
                            type="button"
                            className="recommend-poster"
                            onClick={() => onQueueItems([item])}
                            disabled={busy || queued}
                            title={queued ? '已在队列' : '加到当前视频之后'}
                          >
                            {item.poster ? (
                              <img src={item.poster} alt="" loading="lazy" referrerPolicy="no-referrer" />
                            ) : (
                              <span className="recommend-poster-fallback"><Icon name="film" size={18} /></span>
                            )}
                          </button>
                          <div className="recommend-body">
                            <span className="recommend-source">
                              @{entry.handle}
                              {item.createdAt ? ` · ${formatRelativeTime(item.createdAt)}` : ''}
                            </span>
                            <span className="recommend-title" title={title}>{title}</span>
                            {body ? <small className="recommend-text">{body}</small> : null}
                            <div className="recommend-buttons">
                              <button
                                type="button"
                                className="text-button"
                                onClick={() => onQueueItems([item])}
                                disabled={busy || queued}
                                title="加到当前视频之后，不打断正在播放的视频"
                              >
                                {queued ? '已在队列' : '入队'}
                              </button>
                            </div>
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                ) : null}

                {items.length > PREVIEW_COUNT ? (
                  <button
                    type="button"
                    className="text-button follow-more"
                    onClick={() => toggleExpanded(key)}
                  >
                    <Icon name={open ? 'chevron-up' : 'chevron-down'} size={14} />
                    {open ? '收起' : `展开全部 ${items.length} 条`}
                  </button>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : (
        <div className="panel-empty">
          <p className="panel-note">
            关注 X 作者后，这里会列出他们最近发布的视频，可以一键加进房间队列。
          </p>
          <button type="button" className="btn secondary" onClick={onOpenDiscover}>
            去发现视频
          </button>
        </div>
      )}

      <p className="panel-note">
        关注列表只保存在你的账号，不会同步给房间成员；只有入队动作会作为房间消息发送。
        只有每位作者最新的一批十条会写进账号加密库，再刷出的更早视频只留在本机本次房间会话。
      </p>
    </section>
  );
}

export default memo(FollowsPanel);
