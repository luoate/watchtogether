// Discover tab: keyword search through the paired computer, the account's
// keyword shortcuts, and the recommendation queue.

import { memo, useCallback, useMemo } from 'react';
import { Icon } from '../../icons.jsx';
import { MAX_SEARCH_QUERY } from '../sanitize.js';
import { TOPIC_MAX_LENGTH } from '../../topics.js';
import { RecommendationPanel } from '../../RecommendationPanel.jsx';

function DiscoveryPanel({
  active,
  isPublicRoom,
  agentConnected,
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
    randomSearch,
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
        <h2 id="discover-title">发现</h2>
        <span className="meta">{isPublicRoom ? '公开房间' : '经电脑端搜索'}</span>
      </div>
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
          <button
            className="btn secondary"
            type="button"
            onClick={randomSearch}
            disabled={!agentConnected || searchBusy}
            title="随机挑一个话题，从 x.com 搜视频并插到当前视频后面"
          >
            <Icon name="shuffle" size={16} />
            随便看看
          </button>
        </div>
      </form>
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
                  title={`搜索“${topic}”并把结果加入队列`}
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
          <p className="panel-note">
            还没有关键词按钮。点“编辑”添加，之后点一下就会自动搜索并把结果加到队列。
          </p>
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
        搜索和随机推荐都在电脑端已登录的 x.com 里完成，服务器只转发加密结果。
        结果优先排到当前视频后面，不打断播放；没有当前视频时从第一条开始。
        关键词按钮属于当前账号，点一下就把结果加到队列；所有房间通用。
      </p>
    </section>
  );
}

export default memo(DiscoveryPanel);
