// Follows tab: followed X authors, one page of their newest videos each, and
// the manual add / direct-extension setup that keeps the list out of room
// messages. A card is a preview; enqueueing puts the video right after what is
// playing, so follow videos never interrupt the current one.

import { memo, useState } from 'react';
import { followKey } from '@wt/shared';
import { Icon } from '../../icons.jsx';
import { formatRelativeTime } from '../../utils/time.js';

const PREVIEW_COUNT = 1;

function titleOf(item) {
  const line = String(item?.text || '')
    .split('\n')
    .map((part) => part.trim())
    .find(Boolean);
  if (line) return line;
  if (item?.platform === 'youtube') return item?.handle ? `${item.handle} 的视频` : 'YouTube 视频';
  return item?.handle ? `@${item.handle} 的视频` : 'X 视频';
}

function bodyOf(item) {
  const text = String(item?.text || '');
  const at = text.indexOf('\n');
  return at >= 0 ? text.slice(at + 1).trim() : '';
}

function displayFollowLabel(entry) {
  if (entry?.platform === 'youtube') {
    if (entry.handle) return `@${entry.handle}`;
    return entry.name || entry.channelId || 'YouTube';
  }
  return `@${entry.handle}`;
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
  const [platformFilter, setPlatformFilter] = useState('all');
  const connected = Boolean(extensionId) && bridgeAvailable;
  const hasYouTube = follows.some((entry) => entry.platform === 'youtube');
  const hasX = follows.some((entry) => entry.platform !== 'youtube');
  const activeFilter = platformFilter === 'youtube' && !hasYouTube
    ? 'all'
    : platformFilter === 'x' && !hasX
      ? 'all'
      : platformFilter;
  // An unfollowed author must not leave the panel looking empty.
  const activeOnlyEntry = follows.find((entry) => followKey(entry) === onlyKey) || null;
  const activeOnlyKey = activeOnlyEntry ? onlyKey : '';
  const shownFollows = activeOnlyKey
    ? follows.filter((entry) => followKey(entry) === activeOnlyKey)
    : activeFilter === 'all'
      ? follows
      : follows.filter((entry) => (entry.platform === 'youtube' ? 'youtube' : 'x') === activeFilter);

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
          {activeOnlyEntry
            ? `只看 ${displayFollowLabel(activeOnlyEntry)}`
            : `${follows.length} 位 · 本账号`}
        </span>
      </div>

      <form className="follows-add" onSubmit={submitFollow}>
        <label className="field">
          <span>关注作者 / 频道</span>
          <input
            className="input"
            value={handleDraft}
            onChange={(event) => setHandleDraft(event.target.value)}
            placeholder="@handle、x.com 或 youtube.com/@频道 / UC..."
            spellCheck={false}
            autoComplete="off"
          />
        </label>
        <button type="submit" className="btn secondary" disabled={!handleDraft.trim()}>
          <Icon name="user-plus" size={15} />
          关注
        </button>
      </form>

      {hasYouTube && hasX && !activeOnlyKey ? (
        <div className="platform-switcher" role="group" aria-label="按平台筛选关注">
          {[
            { id: 'all', label: `全部 (${follows.length})` },
            { id: 'x', label: 'X' },
            { id: 'youtube', label: 'YouTube' },
          ].map((tab) => (
            <button
              key={tab.id}
              type="button"
              className={`platform-pill${activeFilter === tab.id ? ' active' : ''}`}
              onClick={() => setPlatformFilter(tab.id)}
            >
              {tab.label}
            </button>
          ))}
        </div>
      ) : null}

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
            ? '刷新会经房间加密请在线的电脑代读。'
            : bridgeAvailable
              ? '填写扩展 ID 后由本机扩展直接读取。'
              : '电脑不在线时显示上次刷新的缓存。'}
        </p>
      ) : null}

      {error ? <p className="form-error" role="alert">{error}</p> : null}
      {notice ? <p className="panel-note" role="status">{notice}</p> : null}

      {follows.length ? (
        <ul className="follows-list">
          {shownFollows.map((entry) => {
            const key = followKey(entry);
            const isYouTube = entry.platform === 'youtube';
            const label = displayFollowLabel(entry);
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
                      (entry.name || entry.handle || entry.channelId || '?').slice(0, 1).toUpperCase()
                    )}
                  </span>
                  <div className="follow-body">
                    <div className="follow-head">
                      <strong>{label}</strong>
                      <span className="meta">{isYouTube ? 'YouTube' : 'X'}</span>
                      {entry.name && entry.name !== label ? <small className="follow-name">{entry.name}</small> : null}
                      <button
                        type="button"
                        className={`text-button follow-only${activeOnlyKey === key ? ' active' : ''}`}
                        onClick={() => setOnlyKey(activeOnlyKey === key ? '' : key)}
                        title={activeOnlyKey === key ? '显示全部关注' : `只看 ${label}`}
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
                        onClick={() => onRefreshAuthor(entry)}
                        disabled={busy}
                        title={connected && !isYouTube
                          ? '通过本机扩展读取这位作者的视频'
                          : agentOnline
                            ? '经房间请在线电脑读取最新视频'
                            : '刷新需要一台在线的电脑'}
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
                        onClick={() => onRemove(entry)}
                        aria-label={`取消关注 ${label}`}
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
                              {label}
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
          <p className="panel-note">关注 X 作者或 YouTube 频道后，这里会列出他们的视频。</p>
          <button type="button" className="btn secondary" onClick={onOpenDiscover}>
            去发现视频
          </button>
        </div>
      )}

      <p className="panel-note">
        关注列表只保存在你的账号，不会同步给房间成员；只有入队动作会广播给房间。
        只有最新一批十条会写进加密库。
      </p>
    </section>
  );
}

export default memo(FollowsPanel);
