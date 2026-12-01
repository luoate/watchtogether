import React from 'react';
import { AGENT_URL, SERVER_URL } from '../../config.js';
import SideTabs from './SideTabs.jsx';
import DiscoveryPanel from './DiscoveryPanel.jsx';
import FavoritesPanel from './FavoritesPanel.jsx';
import SeenHistoryPanel from './SeenHistoryPanel.jsx';
import FollowsPanel from './FollowsPanel.jsx';
import SettingsPanel from './SettingsPanel.jsx';
import ParsePanel from './ParsePanel.jsx';
import ManagePanel from './ManagePanel.jsx';
import ChatPanel from './ChatPanel.jsx';
import RoomInfoPanel from './RoomInfoPanel.jsx';

export default function RoomSideDrawer({
  drawerOpen,
  onCloseDrawer,
  sideTab,
  onSelectTab,
  role,
  roomId,
  isPublicRoom,
  isSoloRoom,
  roomInfo,
  user,
  ownerToken,
  agentConnected,
  requestFeedback,
  onRetryDiscovery,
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
  onAcceptAllCandidates,
  onToggleAutoRefill,
  followHandles,
  onToggleFollowAuthor,
  favorites,
  onUseFavoritesAsQueue,
  onPlayFavorite,
  onQueueFavorite,
  onRemoveFavorite,
  onOpenDiscover,
  seenHistory,
  onPlayHistoryItem,
  onQueueHistoryItem,
  onClearSeenHistory,
  follows,
  followsFeed,
  queuedIds,
  onConnectFollowExtension,
  onAddFollow,
  onRemoveFollow,
  onRefreshFollowAuthor,
  onQueueFollowItems,
  libraryState,
  libraryError,
  libraryBusy,
  libraryStateLabel,
  librarySyncedLabel,
  onSyncLibraryNow,
  hostPlayback,
  onChangeHostPlayback,
  computerDelivery,
  tweetId,
  onTweetId,
  onResolveTweet,
  manageName,
  onManageName,
  manageBusy,
  manageError,
  onRenameRoom,
  confirmDestroy,
  onConfirmDestroy,
  onDestroyRoom,
  chat,
  onSendChat,
  onCaptureMarker,
  onJumpToMarker,
  chatConnected,
  ownClientId,
  chatListRef,
  senderName,
  decryptFailures,
  envelopeLog,
}) {
  return (
    <>
      <aside className={`side${drawerOpen ? ' drawer-open' : ''}`}>
        <SideTabs
          active={sideTab}
          onSelect={onSelectTab}
          onClose={onCloseDrawer}
          role={role}
          favoriteCount={favorites.length}
          seenCount={seenHistory.length}
          followCount={follows.length}
          chatCount={chat.length}
        />

        {requestFeedback ? (
          <div className="request-feedback" role="status">
            <span>{requestFeedback.message}</span>
            {requestFeedback.retry ? (
              <button type="button" className="request-retry" onClick={onRetryDiscovery}>重试</button>
            ) : null}
          </div>
        ) : null}

        <DiscoveryPanel
          active={sideTab === 'discover'}
          isPublicRoom={isPublicRoom}
          agentConnected={agentConnected}
          platform={platform}
          onPlatformChange={onPlatformChange}
          search={search}
          topics={topics}
          topicsEditing={topicsEditing}
          topicDraft={topicDraft}
          onToggleTopicsEditing={onToggleTopicsEditing}
          onTopicDraft={onTopicDraft}
          onAddTopic={onAddTopic}
          onRemoveTopic={onRemoveTopic}
          onSearchTopic={onSearchTopic}
          currentItemRef={currentItemRef}
          recommendation={recommendation}
          currentItem={currentItem}
          queue={queue}
          onRequestRecommendation={onRequestRecommendation}
          onRecommendCandidate={onRecommendCandidate}
          onAcceptAll={onAcceptAllCandidates}
          onToggleAutoRefill={isSoloRoom ? onToggleAutoRefill : undefined}
          followHandles={followHandles}
          onToggleFollow={onToggleFollowAuthor}
        />

        <FavoritesPanel
          active={sideTab === 'favorites'}
          favorites={favorites}
          queue={queue}
          currentItem={currentItem}
          onUseAsQueue={onUseFavoritesAsQueue}
          onPlay={onPlayFavorite}
          onQueue={onQueueFavorite}
          onRemove={onRemoveFavorite}
          onOpenDiscover={onOpenDiscover}
        />

        <SeenHistoryPanel
          active={sideTab === 'seen'}
          history={seenHistory}
          queue={queue}
          currentItem={currentItem}
          onPlay={onPlayHistoryItem}
          onQueue={onQueueHistoryItem}
          onClear={onClearSeenHistory}
        />

        <FollowsPanel
          active={sideTab === 'follows'}
          follows={follows}
          feed={followsFeed.feed}
          busy={followsFeed.busy}
          busyKey={followsFeed.busyKey}
          error={followsFeed.error}
          notice={followsFeed.notice}
          extensionId={followsFeed.extensionId}
          bridgeAvailable={followsFeed.bridgeAvailable}
          agentOnline={followsFeed.agentOnline}
          queuedIds={queuedIds}
          onConnectExtension={onConnectFollowExtension}
          onAdd={onAddFollow}
          onRemove={onRemoveFollow}
          onRefreshAuthor={onRefreshFollowAuthor}
          onQueueItems={onQueueFollowItems}
          onOpenDiscover={onOpenDiscover}
        />

        <SettingsPanel
          active={sideTab === 'settings'}
          libraryState={libraryState}
          libraryError={libraryError}
          libraryBusy={libraryBusy}
          stateLabel={libraryStateLabel}
          syncedLabel={librarySyncedLabel}
          onSyncNow={onSyncLibraryNow}
        />

        <ParsePanel
          localSolo={!roomId}
          sites={recommendation.settings.sites}
          visible={role === 'host' && sideTab === 'parse'}
          role={role}
          agentConnected={agentConnected}
          isSoloRoom={isSoloRoom}
          hostPlayback={hostPlayback}
          onChangeHostPlayback={onChangeHostPlayback}
          platform={platform}
          onPlatformChange={onPlatformChange}
          user={user}
          ownerToken={ownerToken}
          computerDelivery={computerDelivery}
          tweetId={tweetId}
          onTweetId={onTweetId}
          onResolve={onResolveTweet}
        />

        {roomId && (ownerToken || roomInfo?.ownerUserId === user.id) ? (
          <ManagePanel
            visible={sideTab === 'settings'}
            isPublicRoom={isPublicRoom}
            roomName={roomInfo?.name || ''}
            manageName={manageName}
            onManageName={onManageName}
            manageBusy={manageBusy}
            manageError={manageError}
            onRename={onRenameRoom}
            confirmDestroy={confirmDestroy}
            onConfirmDestroy={onConfirmDestroy}
            onDestroy={onDestroyRoom}
          />
        ) : null}

        <ChatPanel
          active={sideTab === 'chat'}
          messages={chat}
          onSend={onSendChat}
          onCaptureMarker={onCaptureMarker}
          onJumpToMarker={onJumpToMarker}
          currentItemId={currentItem?.playback === 'site-native' ? '' : currentItem?.id}
          connected={chatConnected}
          solo={isSoloRoom}
          ownClientId={ownClientId}
          listRef={chatListRef}
          senderName={senderName}
        />

        {roomId && <RoomInfoPanel
          visible={sideTab === 'settings'}
          roomId={roomId}
          isPublicRoom={isPublicRoom}
          roomInfo={roomInfo}
          decryptFailures={decryptFailures}
          envelopeLog={envelopeLog}
          serverUrl={SERVER_URL}
          agentUrl={AGENT_URL}
        />}
      </aside>

      {drawerOpen ? (
        <button
          type="button"
          className="drawer-scrim"
          aria-label="收起面板"
          onClick={onCloseDrawer}
        />
      ) : null}
    </>
  );
}
