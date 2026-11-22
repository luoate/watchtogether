import { freshStatus } from './room-sync.js';

export function peerPlaybackLabel(record, now, participant) {
  if (!freshStatus(record, now, participant)) return '状态未知';
  const s = record.status;
  if (!s.enabled) return '本机不播放';
  if (!s.visible || !s.restored) return '状态未知';
  if (s.error) return '媒体错误';
  if (s.gesture) return '需要点击播放';
  if (s.buffering) return '缓冲中';
  if (!s.clockFresh) return '等待时钟';
  if (!s.ready) return '正在追赶进度';
  return s.paused ? '已暂停' : '播放中';
}

// Summarizes viewers whose playback needs attention, for the top bar. A solo
// room has nobody to report.
export function peerWatchInfo(people, statuses, now, ownClientId) {
  let buffering = 0;
  let gesture = 0;
  let catching = 0;
  for (const person of people || []) {
    if (person.isComputer || person.clientId === ownClientId) continue;
    const label = peerPlaybackLabel(statuses?.get(person.clientId), now, person);
    if (label === '缓冲中') buffering += 1;
    else if (label === '需要点击播放') gesture += 1;
    else if (label === '正在追赶进度') catching += 1;
  }
  const parts = [];
  if (buffering) parts.push(`${buffering} 位缓冲中`);
  if (gesture) parts.push(`${gesture} 位等待点击`);
  if (catching) parts.push(`${catching} 位追赶中`);
  return { count: buffering + gesture + catching, detail: parts.join('，') };
}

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
  advancing = false,
  seeking = false,
  drift = Infinity,
} = {}) {
  if (!hasItem) return 'empty';
  if (!enabled) return 'disabled';
  if (mediaError) return 'error';
  if (autoplayBlocked) return 'gesture';
  if (loading) return 'loading';
  if (buffering) return 'buffering';
  if (!clockFresh) return 'clock-stale';
  if (seeking || Math.abs(drift) > 2.5) return 'catching';
  if (paused && videoPaused) return 'paused';
  if (videoPaused || !advancing || paused) return 'uncertain';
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
    playing: '本机已跟上',
    catching: '正在追赶进度',
    uncertain: '等待播放进度',
  }[state] || '等待播放';
}

export function syncStateInfo({
  roomState = 'idle',
  localState = 'empty',
  sharedPaused = true,
  waitingForPeers = false,
} = {}) {
  if (roomState !== 'connected') {
    const room = roomStateInfo(roomState);
    return { label: room.label, tone: room.tone, detail: '房间连接状态' };
  }
  if (waitingForPeers) {
    return { label: '等待同伴就绪', tone: 'pending', detail: '所有设备缓冲到同一进度后同时开播' };
  }
  const playback = localPlaybackLabel(localState);
  if (localState === 'playing' || localState === 'paused') {
    return { label: playback, tone: 'ready', detail: '仅表示本机相对房间时间线的状态，不代表其他成员' };
  }
  return { label: playback, tone: localState === 'error' ? 'error' : 'pending', detail: '本机播放状态' };
}
