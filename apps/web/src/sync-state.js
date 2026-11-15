export const ROOM_STATE_LABELS = {
  idle: { label: '未连接', tone: 'idle' },
  connecting: { label: '连接中', tone: 'pending' },
  joining: { label: '加入中', tone: 'pending' },
  restoring: { label: '恢复中', tone: 'pending' },
  connected: { label: '已连接', tone: 'ready' },
  reconnecting: { label: '重连中', tone: 'pending' },
  error: { label: '连接失败', tone: 'error' },
  closed: { label: '房间已结束', tone: 'error' },
};

export function roomStateInfo(state) {
  return ROOM_STATE_LABELS[state] || ROOM_STATE_LABELS.idle;
}

export function localPlaybackState({
  enabled = true,
  hasItem = false,
  loading = false,
  buffering = false,
  autoplayBlocked = false,
  mediaError = '',
  paused = true,
  videoPaused = true,
  clockFresh = false,
} = {}) {
  if (!hasItem) return 'empty';
  if (!enabled) return 'disabled';
  if (mediaError) return 'error';
  if (autoplayBlocked) return 'gesture';
  if (loading) return 'loading';
  if (buffering) return 'buffering';
  if (!clockFresh) return 'clock-stale';
  if (paused || videoPaused) return 'paused';
  return 'playing';
}

export function localPlaybackLabel(state) {
  return {
    empty: '未选择视频',
    disabled: '本机不播放',
    error: '媒体错误',
    gesture: '需要点击播放',
    loading: '载入中',
    buffering: '缓冲中',
    'clock-stale': '等待时钟',
    paused: '已暂停',
    playing: '本机播放中',
  }[state] || '等待播放';
}

export function syncStateInfo({
  roomState = 'idle',
  localState = 'empty',
  sharedPaused = true,
} = {}) {
  if (roomState !== 'connected') {
    const room = roomStateInfo(roomState);
    return { label: room.label, tone: room.tone, detail: '房间连接状态' };
  }
  const playback = localPlaybackLabel(localState);
  if (localState === 'playing') {
    return { label: sharedPaused ? '暂停' : '同步', tone: 'ready', detail: '房间连接正常，本机播放时钟有效' };
  }
  return { label: playback, tone: localState === 'error' ? 'error' : 'pending', detail: '本机播放状态' };
}
