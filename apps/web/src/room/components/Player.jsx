import { itemExternalUrl, SITE_NAMES } from '@wt/shared';
// Player — the video stage: video element, overlays, and transport bar.
// Owns the playback-position subscription so timeupdate never re-renders the
// rest of the room. Handlers come in through the stable `api` ref, so memo()
// can skip this subtree whenever none of the rendered values changed.

import { memo, useEffect, useRef, useSyncExternalStore } from 'react';
import { START_GRACE_MS } from '../../playback-sync.js';
import { bufferedAhead } from '../../room-sync.js';
import { Icon } from '../../icons.jsx';
import AuthorAction from './AuthorAction.jsx';
import { StageTrack } from '../../stage/StageTrack.jsx';
import { formatTime } from '../../utils/time.js';
import { hasBilibiliMedia } from '../bilibili-media.js';

function Player({
  // Stable refs
  videoRef, onVideoRef, playerRef, seekInputRef, moreMenuRef, watchProgressRef,
  currentItemRef, playbackRef, seekingRef, bufferingRef, startGraceUntilRef,
  // Position store + stable action bag
  positionStore, api,
  // Item
  currentItem, variant, isSoloRoom, localPlaybackEnabled, generation, preloadAuto,
  isEmbedded, nativeEmbed, onHostRef,
  // Stage rail
  stageMode, stageFill, stageImmersive, stageTrackRef, stagePrevItem, stageNextItem,
  // Playback state
  playbackPaused, loading, buffering, mediaError, videoAspect,
  soundPrompt, autoplayBlocked, controlsAwake, isMuted, volume, following,
  roomState, duration,
  // Player UI
  isFullscreen, theater, moreOpen, debugVisible, debugStore, qualityPref,
  localRate,
  // Native video fullscreen availability (iPhone Safari only)
  nativeFullscreenAvailable, nativeFullscreenActive,
  favoriteActive, followAuthorActive, exploreNextBusy, agentConnected, infoHidden, toggleInfo,
  queueLength, queueCursor, maxQueueItems, exploreNextLimit,
  syncLabel, syncTone, syncTitle,
}) {
  const positionMs = useSyncExternalStore(positionStore.subscribe, positionStore.get);
  const debugStats = useSyncExternalStore(debugStore.subscribe, debugStore.get);
  const authorizedBilibili = hasBilibiliMedia(currentItem);
  const progress = duration > 0 ? Math.min(100, Math.max(0, (positionMs / 1000 / duration) * 100)) : 0;
  const lastWholeSecondRef = useRef(0);

  function updateBufferedBar(video) {
    const input = seekInputRef.current;
    if (!input || !video) return;
    const dur = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : duration;
    if (!dur || dur <= 0) {
      input.style.setProperty('--buffered', '0%');
      return;
    }
    const ct = video.currentTime || 0;
    const end = ct + bufferedAhead(video, ct);
    const pct = Math.min(100, Math.max(0, (end / dur) * 100));
    input.style.setProperty('--buffered', `${pct}%`);
  }

  // The seek bar is uncontrolled: a controlled value={} makes React write the
  // pre-drag position back after every input event, which kills the drag and
  // leaves endSeek() reading the old value on pointer-up. Sync the DOM value
  // from the store while the user is not dragging instead.
  useEffect(() => {
    const input = seekInputRef.current;
    if (!input || seekingRef.current) return;
    const next = String(Math.min(positionMs / 1000, duration || 0));
    if (input.value !== next) input.value = next;
  }, [positionMs, duration, seekInputRef, seekingRef]);

  // iPhone Safari fullscreen happens on the <video> element itself and never
  // fires document-level events. Bind to the element here because the element
  // is replaced whenever the generation key changes; an effect keyed only by
  // the item id would keep listening on the detached one.
  useEffect(() => {
    const video = videoRef.current;
    if (!video || typeof video.addEventListener !== 'function') return undefined;
    const onBegin = () => api.current.setIsFullscreen(true);
    const onEnd = () => api.current.setIsFullscreen(false);
    video.addEventListener('webkitbeginfullscreen', onBegin);
    video.addEventListener('webkitendfullscreen', onEnd);
    return () => {
      video.removeEventListener('webkitbeginfullscreen', onBegin);
      video.removeEventListener('webkitendfullscreen', onEnd);
    };
  }, [api, videoRef, generation, localPlaybackEnabled]);

  // The picture itself. In stage mode it is slotted into the middle card of
  // the rail, so only the current item ever owns a decoder.
  // YouTube items play through an iframe backed by the media shim: the host
  // div replaces the <video> element and videoRef.current points at the shim,
  // which exposes the same property surface to the sync loop.
  const media = localPlaybackEnabled ? (
    nativeEmbed ? (
      <div className="site-picture">
        {/* WebKit inherits the page's no-referrer meta into this frame, which
            makes Bilibili's mobile player refuse third-party embeds. Origin is
            enough for its whitelist and keeps the room path hidden. */}
        <iframe key={currentItem.id} src={nativeEmbed.embed} title={nativeEmbed.label + ' 播放器'}
          referrerPolicy={currentItem?.platform === 'bilibili' ? 'origin' : undefined}
          allow="autoplay; fullscreen; picture-in-picture" allowFullScreen />
      </div>
    ) : isEmbedded ? (
      <div
        key={generation}
        className={`yt-frame-host${(autoplayBlocked || mediaError) ? ' allow-native' : ''}`}
      >
        <div className="yt-frame-mount" ref={onHostRef} />
        <div
          className="stage-yt-shield"
          onClick={(event) => api.current.onVideoClick(event)}
        />
      </div>
    ) : (
    <video
      key={isSoloRoom ? undefined : generation}
      ref={onVideoRef || videoRef}
      data-item-id={currentItem.id}
      src={variant?.url || ''}
      poster={currentItem.poster || undefined}
      playsInline
      preload={preloadAuto ? 'auto' : 'metadata'}
      referrerPolicy="no-referrer"
      onLoadStart={(event) => {
        event.currentTarget.classList.remove('is-ready');
        seekInputRef.current?.style.setProperty('--buffered', '0%');
        api.current.setLoading(true);
      }}
      onCanPlay={(event) => {
        // The card behind holds the poster until the first real frame is
        // decoded, so the fade never exposes an empty (black) picture.
        event.currentTarget.classList.add('is-ready');
        api.current.setMediaError('');
        api.current.setLoading(false);
        bufferingRef.current = false;
        api.current.setBuffering(false);
        api.current.applyPlayback(playbackRef.current);
      }}
      onPlaying={(event) => {
        if (event.currentTarget.dataset.itemId !== currentItemRef.current?.id) return;
        // Restarting (or resuming) is not a sync problem; give the opening
        // frames the same quiet window as a fresh item.
        startGraceUntilRef.current = Math.max(startGraceUntilRef.current, api.current.serverNow() + START_GRACE_MS);
        api.current.setLoading(false);
        bufferingRef.current = false;
        api.current.setBuffering(false);
        api.current.applyPlayback(playbackRef.current);
      }}
      onWaiting={() => {
        bufferingRef.current = true;
        api.current.setBuffering(true);
      }}
      onSeeking={() => {
        bufferingRef.current = true;
        api.current.setBuffering(true);
        watchProgressRef.current.lastAt = 0;
      }}
      onSeeked={() => {
        bufferingRef.current = false;
        api.current.setBuffering(false);
        api.current.applyPlayback(playbackRef.current);
      }}
      onPause={() => {
        // mediaSample feeds the idle timer and the stage badge; without this
        // the last timeupdate would keep reporting "playing" after a pause.
        api.current.sampleMedia();
        // A pause from the native player (iOS fullscreen) must reach the room,
        // otherwise the correction tick starts the video again right away.
        api.current.handleMediaPause();
      }}
      onPlay={() => {
        const video = videoRef.current;
        if (!video) return;
        api.current.setIsMuted(video.muted);
        if (!video.muted) {
          api.current.setAutoplayBlocked(false);
          api.current.setSoundPrompt(false);
        }
        api.current.handleMediaPlay();
      }}
      onVolumeChange={() => {
        const video = videoRef.current;
        if (!video) return;
        api.current.setIsMuted(video.muted);
        if (!video.muted) {
          api.current.setAutoplayBlocked(false);
          api.current.setSoundPrompt(false);
        }
      }}
      onLoadedMetadata={(event) => {
        api.current.onLoadedMetadata(event);
        updateBufferedBar(event.currentTarget);
      }}
      onProgress={(event) => {
        updateBufferedBar(event.currentTarget);
      }}
      onEnded={(event) => api.current.handleMediaEnded(event.currentTarget)}
      onTimeUpdate={(event) => {
        if (seekingRef.current) return;
        const video = event.currentTarget;
        api.current.sampleMedia();
        api.current.notePlaybackProgress(video);

        const ms = video.currentTime * 1000;
        const whole = Math.floor(ms / 1000);
        // Publish the position once per whole second; the slider head and
        // buffer bar still track in real time through the CSS custom prop
        // written directly to the DOM below.
        if (whole !== lastWholeSecondRef.current) {
          lastWholeSecondRef.current = whole;
          positionStore.set(ms);
        }
        try {
          const positionSeconds = video.currentTime;
          const dur = duration || 0;
          const pct = dur > 0 ? Math.min(100, Math.max(0, (positionSeconds / dur) * 100)) : 0;
          seekInputRef.current?.style.setProperty('--progress', `${pct}%`);
          updateBufferedBar(video);
        } catch { /* Ref may have been cleared. */ }

        // A timeupdate proves that playback is progressing. A prior waiting
        // event can outlive its matching playing event on some streamed
        // sources, so clear stale UI then.
        if (!video.paused && !video.seeking && video.readyState >= 3 && bufferingRef.current) {
          bufferingRef.current = false;
          api.current.setBuffering(false);
          api.current.setLoading(false);
        }
      }}
      onError={() => api.current.onVideoError()}
    />
    )
  ) : (
    <div className="local-playback-off" role="status">
      <Icon name="monitor" size={32} />
      <strong>本机不播放视频</strong>
      <span>{isSoloRoom ? '解析服务保持在线' : '解析与同步保持在线，其他设备继续播放'}</span>
      <button type="button" className="btn secondary" onClick={() => api.current.changeHostPlayback(true)}>
        开启本机播放
      </button>
    </div>
  );

  return (
    <div
      className={`player${nativeEmbed ? ' site-controls' : ''}${isFullscreen ? ' is-fullscreen' : ''}${theater ? ' theater' : ''}${!controlsAwake ? ' controls-idle' : ''}`}
      ref={playerRef}
    >
      <div
        className="video-frame"
        style={{ '--aspect': videoAspect || 16 / 9 }}
        onPointerDown={stageMode ? (event) => api.current.stagePointerDown(event) : undefined}
        onClick={nativeEmbed || isEmbedded ? undefined : (event) => api.current.onVideoClick(event)}
      >
        {stageMode ? (
          <StageTrack
            trackRef={stageTrackRef}
            currentItem={currentItem}
            prevItem={stagePrevItem}
            nextItem={stageNextItem}
            api={api}
          >
            {media}
          </StageTrack>
        ) : media}

        {stageMode && !nativeEmbed ? (
          // The transport's own play button is hidden in stage mode; this is
          // the only play control there. It stays in the DOM while playing so
          // a keyboard can still reach it, and only draws while paused.
          <button
            type="button"
            className={`stage-play-badge${playbackPaused && !autoplayBlocked && !mediaError ? ' is-on' : ''}`}
            onClick={(event) => {
              event.stopPropagation();
              api.current.togglePlay();
            }}
            title={playbackPaused ? '播放' : '暂停'}
            aria-label={playbackPaused ? '播放' : '暂停'}
          >
            <Icon name={playbackPaused ? 'play' : 'pause'} size={30} />
          </button>
        ) : null}

        {!nativeEmbed && soundPrompt && !autoplayBlocked && !mediaError ? (
          <button
            type="button"
            className="sound-pill"
            onClick={(event) => {
              event.stopPropagation();
              void api.current.resumeFromGesture();
            }}
          >
            <Icon name="volume-x" size={16} />
            开启声音
          </button>
        ) : null}

        {!nativeEmbed && autoplayBlocked && !mediaError ? (
          <button
            type="button"
            className="tap-gate"
            onClick={(event) => {
              event.stopPropagation();
              void api.current.resumeFromGesture();
            }}
          >
            <span className="tap-gate-icon"><Icon name="play" size={22} /></span>
            <span className="tap-gate-label">点击开始播放</span>
            <span className="tap-gate-note">手机浏览器需要一次触摸</span>
          </button>
        ) : null}

        {!nativeEmbed && mediaError ? (
          <div className="media-error" role="alert">
            <span className="media-error-icon"><Icon name="alert" size={22} /></span>
            <strong>视频无法播放</strong>
            <p>{mediaError}</p>
            {authorizedBilibili ? (
              <p className="media-error-hint">授权视频源不可用。可以留在房间内重试。</p>
            ) : !isEmbedded ? (
              <p className="media-error-hint">
                电脑能播、手机黑屏时，通常是手机网络无法访问 X 的 CDN
                （video.twimg.com）。本应用只转发加密链接，不代理视频。
              </p>
            ) : null}
            <div className="media-error-actions">
              <button type="button" className="btn primary" onClick={() => api.current.retryVideo()}>
                重试
              </button>
              {isEmbedded ? (
                <a href={itemExternalUrl(currentItem)} target="_blank" rel="noreferrer">
                  在 {SITE_NAMES[currentItem?.platform] || '原站'} 打开
                  <Icon name="external" size={14} />
                </a>
              ) : variant?.url && !authorizedBilibili ? (
                <a href={variant.url} target="_blank" rel="noreferrer">
                  打开直链
                  <Icon name="external" size={14} />
                </a>
              ) : null}
            </div>
          </div>
        ) : null}

        {!nativeEmbed && (loading || buffering) && !mediaError && !autoplayBlocked && !playbackPaused ? (
          <div className="buffer-overlay" role="status" aria-live="polite">
            <span className="buffer-spinner" aria-hidden="true" />
            <span>{loading ? '载入中' : '缓冲中'}</span>
          </div>
        ) : null}

        {!nativeEmbed && debugVisible ? (
          <div className="player-debug" aria-hidden="true">
            {debugStats ? (
              <>
                <span>漂移 {debugStats.drift.toFixed(2)}s</span>
                <span>目标 {debugStats.target.toFixed(1)}s</span>
                <span>当前 {debugStats.current.toFixed(1)}s</span>
                <span>缓存 {debugStats.buffered.toFixed(1)}s</span>
                <span>就绪 {debugStats.readyState}</span>
                <span>速率 {debugStats.rate.toFixed(2)}</span>
                <span>时钟 ±{Math.round(debugStats.rtt / 2)}ms</span>
                <span>{debugStats.buffering ? '缓冲' : '播放'}</span>
              </>
            ) : <span>等待播放数据…</span>}
          </div>
        ) : null}

      </div>

      <div className="transport" onPointerDown={() => api.current.wakeControls()}>
        {!nativeEmbed && <input
          ref={seekInputRef}
          className="seek"
          type="range"
          min="0"
          max={duration || 0}
          step="0.1"
          disabled={!(duration > 0) || roomState !== 'connected'}
          defaultValue={0}
          style={{ '--progress': `${progress}%` }}
          aria-label="播放进度"
          aria-valuetext={`${formatTime(positionMs / 1000)} / ${formatTime(duration)}`}
          onPointerDown={() => api.current.beginSeek()}
          onPointerUp={() => api.current.endSeek()}
          onPointerCancel={() => api.current.cancelSeek()}
          onTouchStart={() => api.current.beginSeek()}
          onTouchEnd={() => api.current.endSeek()}
          onInput={(event) => api.current.onSeek(event)}
          onChange={(event) => api.current.onSeek(event)}
          onKeyUp={() => api.current.commitSeekDebounced()}
          onBlur={() => api.current.endSeek()}
        />}

        <div className="transport-row">
          <div className="transport-group">
            <button
              type="button"
              className="icon-button"
              onClick={() => api.current.queuePrev()}
              disabled={queueCursor <= 0}
              title="上一条（键盘 ↑ / K）"
              aria-label="上一条"
            >
              <Icon name="chevron-left" size={19} />
            </button>
            {!nativeEmbed && <>
              <button
                type="button"
                className="icon-button skip-button"
                onClick={() => api.current.seekBy(-10)}
                title="快退 10 秒"
                aria-label="快退 10 秒"
              >
                <Icon name="rewind" size={17} />
              </button>
              <button
                type="button"
                className="play-button"
                disabled={roomState !== 'connected'}
                onClick={() => api.current.togglePlay()}
                title={playbackPaused ? '播放' : '暂停'}
                aria-label={playbackPaused ? '播放' : '暂停'}
              >
                <Icon
                  name={playbackPaused ? 'play' : 'pause'}
                  size={playbackPaused ? 20 : 18}
                />
              </button>
              <button
                type="button"
                className="icon-button skip-button seek-forward-button"
                onClick={() => api.current.seekBy(10)}
                title="快进 10 秒"
                aria-label="快进 10 秒"
              >
                <Icon name="forward" size={17} />
              </button>
            </>}
            <button
              type="button"
              className="icon-button"
              onClick={() => api.current.queueNext()}
              disabled={queueCursor < 0 || queueCursor + 1 >= queueLength}
              title="下一条（键盘 ↓ / J）"
              aria-label="下一条"
            >
              <Icon name="chevron-right" size={19} />
            </button>
          </div>

          {nativeEmbed ? (
            <a className="site-player-link" href={nativeEmbed.url} target="_blank" rel="noreferrer"
              title={isSoloRoom ? '播放、进度和音量可在画面内调节' : '房间同步选片，播放进度可在画面内调节'}>
              {!isSoloRoom && '同步选片 · '}在{nativeEmbed.label}打开 <Icon name="external" size={13} />
            </a>
          ) : <span className="timecode">
            {formatTime(positionMs / 1000)}
            <span>/</span>
            {formatTime(duration)}
          </span>}

          <div className="transport-group end">
            {isSoloRoom || nativeEmbed ? null : (
              <>
                <button
                  type="button"
                  className={`icon-button follow-button${following ? ' following' : ''}`}
                  onClick={() => api.current.followRoom()}
                  disabled={following || roomState !== 'connected' || !localPlaybackEnabled || !currentItem}
                  title={following ? '正在校准时钟…' : '校准时钟并跟上房间进度'}
                  aria-label={following ? '正在校准时钟' : '跟上房间进度'}
                >
                  <Icon name="refresh" size={17} />
                </button>
                <span className={`sync-state ${syncTone}`} title={syncTitle}>
                  <span className={`sync-dot ${syncTone}`} />
                  {syncLabel}
                </span>
              </>
            )}
            {stageMode && !isFullscreen && !theater && <button type="button" className="icon-button feed-chat" onClick={() => api.current.openChat()} aria-label="房间聊天"><Icon name="message" size={18} /></button>}
            <AuthorAction item={currentItem} followed={followAuthorActive} onToggle={api.current.toggleFollowAuthor} className="icon-button follow-author-icon" compact />
            <button type="button" className="icon-button info-toggle" onClick={toggleInfo} aria-pressed={infoHidden}
              title={infoHidden ? '显示简介' : '隐藏简介'} aria-label={infoHidden ? '显示简介' : '隐藏简介'}>
              <Icon name="captions" size={17} />
            </button>
            <button
              type="button"
              className={`icon-button favorite-icon${favoriteActive ? ' active' : ''}`}
              onClick={() => api.current.favoriteCurrentItem()}
              disabled={!currentItem}
              title={favoriteActive ? '取消收藏' : '收藏这个视频'}
              aria-label={favoriteActive ? '取消收藏' : '收藏这个视频'}
              aria-pressed={favoriteActive}
            >
              <Icon name="star" size={17} fill={favoriteActive ? 'currentColor' : 'none'} />
            </button>
            <button
              type="button"
              className={`icon-button explore-next-button${exploreNextBusy ? ' active' : ''}`}
              onClick={() => api.current.requestExploreNext()}
              disabled={!agentConnected || !currentItem || exploreNextBusy || queueLength >= maxQueueItems}
              title={exploreNextBusy
                ? '正在找探索内容…'
                : `把 ${exploreNextLimit} 条探索视频排到下一条，不打断当前播放`}
              aria-label={`探索入列：把 ${exploreNextLimit} 条探索视频排到下一条`}
              aria-busy={exploreNextBusy}
            >
              <Icon name="sparkles" size={17} />
            </button>
            {!nativeEmbed && <div className="volume-control">
              <button
                type="button"
                className="icon-button mute-button"
                onClick={() => api.current.toggleMute()}
                disabled={!localPlaybackEnabled}
                title={isMuted ? '开启声音（键盘 M）' : '静音（键盘 M）'}
                aria-label={isMuted ? '开启声音' : '静音'}
              >
                <Icon name={isMuted ? 'volume-x' : 'volume-2'} size={18} />
              </button>
              <input
                type="range"
                hidden={currentItem?.platform === 'tiktok'}
                className="volume-slider"
                min="0"
                max="1"
                step="0.02"
                value={isMuted ? 0 : volume}
                disabled={!localPlaybackEnabled}
                onChange={(event) => api.current.changeVolume(Number(event.target.value))}
                style={{ '--vol': `${Math.round((isMuted ? 0 : volume) * 100)}%` }}
                aria-label="音量"
                title={`音量 ${Math.round((isMuted ? 0 : volume) * 100)}%`}
              />
            </div>}
            <div className="menu-anchor" ref={moreMenuRef}>
              <button
                type="button"
                className={`icon-button${moreOpen ? ' active' : ''}`}
                onClick={() => api.current.setMoreOpen(open => !open)}
                title="更多操作"
                aria-label="更多操作"
                aria-haspopup="menu"
                aria-expanded={moreOpen}
              >
                <Icon name="more-horizontal" size={18} />
              </button>
              {moreOpen ? (
                <div className="menu-popover more-popover" role="menu" aria-label="更多播放操作">
                  {stageMode && !nativeEmbed && <button type="button" className="menu-item feed-fullscreen" role="menuitem"
                    onClick={() => api.current.toggleMute()}>{isMuted ? '打开声音' : '静音'}</button>}
                  {stageMode && <button type="button" className="menu-item feed-fullscreen" role="menuitem"
                    disabled={queueCursor <= 0 || roomState !== 'connected'}
                    onClick={() => { api.current.setMoreOpen(false); api.current.queuePrev(); }}>上一条</button>}
                  {stageMode && <button type="button" className="menu-item feed-fullscreen" role="menuitem"
                    onClick={() => { api.current.setMoreOpen(false); api.current.toggleFullscreen(); }}>全屏播放</button>}
                  {!isEmbedded && currentItem?.variants?.length > 1 && localPlaybackEnabled ? <div className="menu-group">
                    <span className="menu-label">画质</span>
                    <button
                      type="button"
                      role="menuitemradio"
                      aria-checked={qualityPref === 'auto'}
                      className={`menu-item${qualityPref === 'auto' ? ' active' : ''}`}
                      onClick={() => api.current.chooseQuality('auto')}
                    >
                      <span>优先高清 · 最高 1080p</span>
                      {qualityPref === 'auto' ? <Icon name="check" size={15} /> : null}
                    </button>
                    <button
                      type="button"
                      role="menuitemradio"
                      aria-checked={qualityPref === 'data'}
                      className={`menu-item${qualityPref === 'data' ? ' active' : ''}`}
                      onClick={() => api.current.chooseQuality('data')}
                    >
                      <span>省流量 · 流畅</span>
                      {qualityPref === 'data' ? <Icon name="check" size={15} /> : null}
                    </button>
                  </div> : null}
                  {isSoloRoom && !nativeEmbed && !['twitch', 'tiktok'].includes(currentItem?.platform) ? (
                    <div className="menu-group">
                      <span className="menu-label">倍速</span>
                      {[0.75, 1, 1.25, 1.5, 2].map((rate) => (
                        <button
                          key={rate}
                          type="button"
                          role="menuitemradio"
                          aria-checked={localRate === rate}
                          className={`menu-item${localRate === rate ? ' active' : ''}`}
                          onClick={() => api.current.chooseLocalRate(rate)}
                        >
                          <span>{rate === 1 ? '正常' : `${rate}×`}</span>
                          {localRate === rate ? <Icon name="check" size={15} /> : null}
                        </button>
                      ))}
                    </div>
                  ) : null}
                  {stageMode && !nativeEmbed ? (
                    <div className="menu-group">
                      <span className="menu-label">画面</span>
                      <button
                        type="button"
                        role="menuitemcheckbox"
                        aria-checked={stageFill === 'cover'}
                        className={`menu-item${stageFill === 'cover' ? ' active' : ''}`}
                        onClick={() => api.current.toggleStageFill()}
                      >
                        <span>裁剪铺满</span>
                        {stageFill === 'cover' ? <Icon name="check" size={15} /> : null}
                      </button>
                    </div>
                  ) : null}
                  <div className="menu-group">
                    <button
                      type="button"
                      role="menuitem"
                      className="menu-item"
                      onClick={() => api.current.switchShell()}
                    >
                      <Icon name={stageMode ? 'panel' : 'film'} size={15} />
                      <span>{stageMode ? '切换到经典界面' : '切换到手机剧场'}</span>
                    </button>
                  </div>
                  <div className="menu-group">
                    <button
                      type="button"
                      role="menuitem"
                      className="menu-item"
                      onClick={() => {
                        api.current.setMoreOpen(false);
                        api.current.setBulkOpen(true);
                      }}
                    >
                      <Icon name="film" size={15} />
                      <span>批量加入链接</span>
                    </button>
                  </div>
                  {!nativeEmbed && <div className="menu-group">
                    <button
                      type="button"
                      role="menuitem"
                      className="menu-item"
                      onClick={() => api.current.setDebugVisible(value => !value)}
                    >
                      <Icon name="activity" size={15} />
                      <span>{debugVisible ? '隐藏播放信息' : '显示播放信息'}</span>
                    </button>
                  </div>}
                </div>
              ) : null}
            </div>
            <button
              type="button"
              className="icon-button fullscreen-button"
              onClick={() => api.current.toggleFullscreen()}
              title={isFullscreen || theater ? '退出全屏（Esc）' : '全屏播放'}
              aria-label={isFullscreen || theater ? '退出全屏' : '全屏播放'}
            >
              <Icon name={isFullscreen || theater ? 'minimize' : 'maximize'} size={18} />
            </button>
            {nativeFullscreenAvailable && !nativeEmbed ? (
              // iPhone Safari only: the native video fullscreen is the only
              // path that offers the floating picture-in-picture window when
              // the user switches away. Hidden entirely on other platforms.
              <button
                type="button"
                className={`icon-button native-fullscreen-button${nativeFullscreenActive ? ' active' : ''}`}
                onClick={() => api.current.toggleNativeVideoFullscreen()}
                title={nativeFullscreenActive ? '退出系统全屏' : '系统全屏：切走时会出现悬浮小窗'}
                aria-label={nativeFullscreenActive ? '退出系统全屏' : '系统全屏'}
              >
                <Icon name="picture-in-picture" size={18} />
              </button>
            ) : null}
            {stageMode ? (
              // Desktop only (hidden by CSS on phones, where the shell already
              // is the page): hides the top bar and panel column.
              <button
                type="button"
                className={`icon-button stage-immersive-button${stageImmersive ? ' active' : ''}`}
                onClick={() => api.current.toggleStageImmersive()}
                title={stageImmersive ? '退出沉浸模式' : '沉浸模式：隐藏顶栏和面板'}
                aria-label={stageImmersive ? '退出沉浸模式' : '进入沉浸模式'}
                aria-pressed={stageImmersive}
              >
                <Icon name={stageImmersive ? 'minimize' : 'panel'} size={17} />
              </button>
            ) : null}
          </div>
        </div>
      </div>
    </div>
  );
}

export default memo(Player);
