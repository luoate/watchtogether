// Discover tab: keyword search through the paired computer, the account's
// keyword shortcuts, and the recommendation queue.

import { memo, useCallback, useMemo } from 'react';
import { Icon } from '../../icons.jsx';
import { MAX_SEARCH_QUERY } from '../sanitize.js';
import { TOPIC_MAX_LENGTH } from '../../topics.js';
import { RecommendationPanel } from '../../RecommendationPanel.jsx';
import PlatformSwitcher from './PlatformSwitcher.jsx';

function DiscoveryPanel({
  active,
  isPublicRoom,
  agentConnected,
  platform,
  onPlatformChange,
  search,
  topics,
  topicsEditing,
  topicDraft,
  onToggleTopicsEditing,
  onTopicDraft,
  onAddTopic,
  onRemoveTopic,
  onSearchTopic,
  currentItemRef,
  recommendation,
  currentItem,
  queue,
  onRequestRecommendation,
  onRecommendCandidate,
  onAcceptAll,
  onToggleAutoRefill,
  followHandles,
  onToggleFollow,
}) {
  const {
    searchQuery,
    setSearchQuery,
    searchBusy,
    requestSearch,
  } = search;
  const queueIds = useMemo(() => new Set(queue.map(item => item.id)), [queue]);
  const acceptCandidate = useCallback(
    (item, placement) => onRecommendCandidate(item, 'accept', placement),
    [onRecommendCandidate],
  );
  const rejectCandidate = useCallback(
    (item) => onRecommendCandidate(item, 'reject'),
    [onRecommendCandidate],
  );

  return (
    <section className="panel" aria-labelledby="discover-title" hidden={!active}>
      <div className="panel-head">
        <h2 id="discover-title">找片</h2>
        <button type="button" className="text-button" onClick={search.openLinks}>粘贴链接</button>
        <span className="meta">{isPublicRoom ? '公开房间' : '经电脑端搜索'}</span>
      </div>
      <PlatformSwitcher platform={platform} sites={recommendation.settings.sites} onChange={onPlatformChange} />
      <form
        className="form-stack"
        onSubmit={(event) => {
          event.preventDefault();
          requestSearch({
            query: searchQuery,
            autoPlay: !currentItemRef.current,
            insertAfterId: currentItemRef.current?.id || '',
          });
        }}
      >
        <label className="field">
          <span>关键词</span>
          <input
            className="input"
            value={searchQuery}
            onChange={(event) => setSearchQuery(event.target.value)}
            placeholder="例如 猫、街舞、宇宙"
            maxLength={MAX_SEARCH_QUERY}
            autoComplete="off"
            spellCheck={false}
          />
        </label>
        <div className="button-row">
          <button
            className="btn primary"
            type="submit"
            disabled={!agentConnected || searchBusy || !searchQuery.trim()}
          >
            <Icon name="search" size={16} />
            {searchBusy ? '正在搜索' : '搜索视频'}
          </button>
        </div>
      </form>
      {search.results.length > 0 && <ul className="recommend-list">{search.results.map(item => (
        <li className="recommend-card" key={item.id}>
          {item.poster && <img className="recommend-poster" src={item.poster} alt="" loading="lazy" referrerPolicy="no-referrer" />}
          <div className="recommend-body"><strong>{item.handle || item.id}</strong><p>{item.text}</p>
            <button type="button" className="text-button" disabled={queueIds.has(item.id)} onClick={() => search.enqueue(item)}>
              {queueIds.has(item.id) ? '已在队列' : '加入待播'}
            </button>
          </div>
        </li>
      ))}</ul>}
      <div className="topic-block">
        <div className="topic-head">
          <span className="meta">关键词按钮</span>
          <button
            type="button"
            className="text-button"
            onClick={onToggleTopicsEditing}
            aria-pressed={topicsEditing}
          >
            {topicsEditing ? '完成' : '编辑'}
          </button>
        </div>
        {topics.length ? (
          <div className="topic-chips">
            {topics.map((topic) => (
              <span key={topic} className="topic-chip">
                <button
                  type="button"
                  className="topic-search"
                  onClick={() => onSearchTopic(topic)}
                  disabled={!agentConnected || searchBusy}
                  title={`搜索“${topic}”的视频`}
                >
                  <Icon name="search" size={13} />
                  {topic}
                </button>
                {topicsEditing ? (
                  <button
                    type="button"
                    className="topic-remove"
                    onClick={() => onRemoveTopic(topic)}
                    aria-label={`删除关键词 ${topic}`}
                  >
                    <Icon name="x" size={12} />
                  </button>
                ) : null}
              </span>
            ))}
          </div>
        ) : (
          <p className="panel-note">还没有关键词。点「编辑」添加，点一下就会搜索并入队。</p>
        )}
        {topicsEditing ? (
          <form
            className="topic-form"
            onSubmit={(event) => {
              event.preventDefault();
              onAddTopic();
            }}
          >
            <input
              className="input"
              value={topicDraft}
              onChange={(event) => onTopicDraft(event.target.value)}
              placeholder="添加关键词，例如 猫"
              maxLength={TOPIC_MAX_LENGTH}
              autoComplete="off"
              spellCheck={false}
            />
            <button className="btn secondary" type="submit" disabled={!topicDraft.trim()}>
              添加
            </button>
          </form>
        ) : null}
      </div>
      <RecommendationPanel
        platform={platform}
        state={recommendation}
        agentConnected={agentConnected}
        currentId={currentItem?.id || ''}
        queueIds={queueIds}
        onRefresh={onRequestRecommendation}
        onAccept={acceptCandidate}
        onAcceptAll={onAcceptAll}
        onReject={rejectCandidate}
        onToggleAuto={onToggleAutoRefill}
        followHandles={followHandles}
        onToggleFollow={onToggleFollow}
      />
      <p className="panel-note">
        搜索结果仅在本机展示。点「加入待播」会追加到房间队尾。
      </p>
    </section>
  );
}

export default memo(DiscoveryPanel);
