import { useRef, useState } from 'react';
import { MSG, randomId } from '@wt/shared';
import { cleanFeedItem, extractMediaTargets } from '@wt/shared';
import { favoriteQueueBatch } from '../favorites.js';
import { confirmationStillValid, queueAdmission } from '../interaction.js';
import { READY_MS, eligiblePeers, generationOf } from '../room-sync.js';
import { hasBilibiliMedia } from './bilibili-media.js';

// Owns queue navigation (next/prev/jump), queue management & confirmations,
// bulk link queueing, and single-tweet parse submission.
export function useQueueActions({
  isSoloRoom,
  localSolo,
  favorites,
  queueRef,
  queueCursorRef,
  currentItemRef,
  playbackRef,
  participantsRef,
  peerStatusRef,
  socketRef,
  clientIdRef,
  sessionIdRef,
  waitRef,
  agentConnectedRef,
  roleRef,
  maxQueueItems,
  serverNow,
  stampIntent,
  sendEvent,
  showItem,
  setStatus,
  defaultPlatform = 'x',
}) {
  const [bulkOpen, setBulkOpen] = useState(false);
  const [bulkBusy, setBulkBusy] = useState(false);
  const [bulkLinks, setBulkLinks] = useState('');
  const [dialogError, setDialogError] = useState('');
  const [confirmation, setConfirmation] = useState(null);
  const [confirmBusy, setConfirmBusy] = useState(false);
  const [queueManaging, setQueueManaging] = useState(false);
  const [tweetId, setTweetId] = useState('');
  const actionBusyRef = useRef(false);

  async function playFavorite(item) {
    if (!item) return;
    if (queueAdmission(queueRef.current, item.id, maxQueueItems) === 'full') {
      setStatus('队列已满，先清理一些再载入收藏');
      return;
    }
    const result = await sendEvent({ type: MSG.QUEUE_ADD, items: [item], selectItemId: item.id });
    if (result.ok) setStatus(`已发送载入请求：@${item.handle || item.id}`);
  }

  async function queueFavorite(item) {
    if (!item) return;
    const admission = queueAdmission(queueRef.current, item.id, maxQueueItems);
    if (admission !== 'ready') {
      setStatus(admission === 'duplicate' ? '这条视频已在队列中' : '队列已满，请先清理不需要的条目');
      return;
    }
    const result = await sendEvent({ type: MSG.QUEUE_ADD, items: [item] });
    if (result.ok) setStatus(`已发送入队请求：@${item.handle || item.id}`);
  }

  function askQueueConfirmation(kind, itemId = '') {
    const items = queueRef.current;
    const currentId = currentItemRef.current?.id || '';
    const pending = Math.max(0, items.length - queueCursorRef.current - 1);
    const played = Math.max(0, queueCursorRef.current);
    const shared = isSoloRoom ? '' : '此操作会同步影响房间内所有观看者。';
    const details = kind === 'replace'
      ? { title: '用收藏替换队列？', message: `将用 ${favoriteQueueBatch(favorites, maxQueueItems).length} 条收藏替换当前 ${items.length} 条队列，载入第一条并暂停。${shared}` }
      : kind === 'clear-pending'
        ? { title: '清空待播视频？', message: `将删除当前视频后面的 ${pending} 条视频，当前播放不变。${shared}` }
        : kind === 'clear-played'
          ? { title: '清理已播记录？', message: `将清空当前视频之前的 ${played} 条已播记录，当前播放不变。${shared}` }
          : { title: '删除当前视频？', message: `将移除正在观看的视频，并切换到剩余队列中的视频；队列为空时停止。${shared}` };
    setDialogError('');
    setConfirmation({ kind, itemId, currentId, ids: items.map(item => item.id), ...details });
  }

  async function useFavoritesAsQueue(confirmed = false, validate = () => true) {
    if (!favorites.length) { setStatus('还没有收藏的视频'); return; }
    if (!confirmed && queueRef.current.length) { askQueueConfirmation('replace'); return; }
    const items = favoriteQueueBatch(favorites, maxQueueItems);
    if (!items.length) { setStatus('收藏体积太大，无法放进一条加密消息'); return; }
    const result = await sendEvent({ type: MSG.QUEUE_SET, items, selectItemId: items[0].id }, validate);
    if (result.ok) setStatus(`已发送替换请求：${items.length} 条收藏${items.length < favorites.length ? '（受消息大小限制，仅使用部分收藏）' : ''}`);
    return result;
  }

  async function confirmQueueAction() {
    if (!confirmation || actionBusyRef.current) return;
    if (!confirmationStillValid(confirmation, queueRef.current, currentItemRef.current?.id || '')) {
      setConfirmation(null);
      setStatus('队列已被更新，请检查后重新操作');
      return;
    }
    actionBusyRef.current = true;
    setConfirmBusy(true);
    try {
      const validate = () => confirmationStillValid(confirmation, queueRef.current, currentItemRef.current?.id || '');
      const result = confirmation.kind === 'replace'
        ? await useFavoritesAsQueue(true, validate)
        : await sendEvent({ type: MSG.QUEUE_EDIT, action: confirmation.kind, itemId: confirmation.itemId }, validate);
      if (result?.ok) setConfirmation(null);
      else setDialogError(result?.message || '操作未发送，请重试');
    } finally {
      actionBusyRef.current = false;
      setConfirmBusy(false);
    }
  }

  function manageQueue(action, itemId = '') {
    // clear-played now removes real history, and clear-pending/removing the
    // current item change what everyone is watching: all three ask first.
    if (action === 'clear-pending' || action === 'clear-played'
      || (action === 'remove' && itemId === currentItemRef.current?.id)) {
      askQueueConfirmation(action, itemId);
      return;
    }
    sendEvent({ type: MSG.QUEUE_EDIT, action, itemId });
  }

  function queueNext(auto = false) {
    if (!socketRef.current?.connected) { setStatus('正在重连，恢复后可以切片'); return; }
    const items = queueRef.current;
    const index = queueCursorRef.current;
    const current = items[index];
    if (!current) return;
    const target = items[index + 1];
    if (!target) {
      if (!auto) setStatus('已经是队列最后一条');
      return;
    }
    const eligible = auto && socketRef.current?.signalSupported ? eligiblePeers(participantsRef.current, peerStatusRef.current, serverNow()) : null;
    const self = `${clientIdRef.current}/${sessionIdRef.current}`;
    if (auto && eligible?.length > 1 && eligible[0] !== self) return;
    const iframeOnly = target.playback === 'site-native' && !hasBilibiliMedia(target);
    const coordinate = !iframeOnly && auto && eligible?.length > 1 && playbackRef.current?.paused === false;
    const paused = iframeOnly || coordinate || Boolean(playbackRef.current?.paused ?? true);
    const intent = stampIntent({ type: MSG.QUEUE_NEXT, fromItemId: current.id, toItemId: target.id, paused });
    if (coordinate) {
      intent.advance = {
        advanceId: generationOf(intent.version),
        generation: intent.generation,
        eligible,
        coordinator: self,
        deadline: serverNow() + READY_MS,
      };
      waitRef.current = intent.advance;
    }
    // Start locally before the encrypted round trip so the next video uses the
    // prefetched buffer immediately. The echoed QUEUE_NEXT is ignored here
    // (its fromItemId now sits behind the cursor) but still advances every
    // other viewer.
    showItem(items, index + 1, {
      paused,
      anchorServerMs: serverNow(),
      updatedBy: clientIdRef.current,
    });
    sendEvent(intent);
  }

  function queuePrev() {
    if (!socketRef.current?.connected) { setStatus('正在重连，恢复后可以切片'); return; }
    const items = queueRef.current;
    const index = queueCursorRef.current;
    const current = items[index];
    if (!current || index <= 0) {
      setStatus('已经是队列第一条');
      return;
    }
    const target = items[index - 1];
    if (!target) return;
    const paused = Boolean(playbackRef.current?.paused ?? true);
    // Waiting for the encrypted round trip makes a swipe look like it
    // overshot and snapped back. Move locally first, exactly like queueNext,
    // and let the echoed QUEUE_PREV be ignored.
    const intent = stampIntent({
      type: MSG.QUEUE_PREV,
      fromItemId: current.id,
      toItemId: target.id,
      paused,
    });
    showItem(items, index - 1, {
      paused,
      anchorServerMs: serverNow(),
      updatedBy: clientIdRef.current,
    });
    sendEvent(intent);
  }

  function queueJump(index) {
    if (!socketRef.current?.connected) { setStatus('正在重连，恢复后可以切片'); return; }
    const items = queueRef.current;
    const target = items[index];
    if (!target) return;
    const fromItemId = currentItemRef.current?.id || '';
    // Clicking the item that is already playing is a no-op; otherwise the
    // selection would rebuild its playback record at 0s.
    if (target.id === fromItemId) return;
    // A jump only moves the cursor: the list is the room's play order, so
    // reordering it would move every played entry under everyone's cursor.
    const intent = stampIntent({
      type: MSG.QUEUE_JUMP,
      fromItemId,
      toItemId: target.id,
      index,
      paused: Boolean(playbackRef.current?.paused ?? true),
    });
    // Switch locally before the encrypted round trip so the click feels direct.
    // The echoed QUEUE_JUMP is ignored by this client (its fromItemId now sits
    // behind the cursor) but still moves every other viewer.
    showItem(items, index, {
      paused: Boolean(playbackRef.current?.paused ?? true),
      anchorServerMs: serverNow(),
      updatedBy: clientIdRef.current,
    });
    sendEvent(intent);
  }

  function resolveTweet(event) {
    event?.preventDefault();
    const target = extractMediaTargets(tweetId, { defaultPlatform })[0];
    if (!target) {
      setStatus('没有识别到视频，请粘贴支持站点的完整播放页链接');
      return;
    }
    if (localSolo && !agentConnectedRef.current && target.platform !== 'x') {
      const item = target.platform === 'short' ? null : cleanFeedItem(target);
      if (item) { void playFavorite(item); return; }
      if (target.platform === 'short') {
        setStatus('分享短链需要电脑端在线才能解析直链');
        return;
      }
    }
    if (!agentConnectedRef.current) {
      setStatus('电脑端解析服务不在线，请先启动 Node 电脑端');
      return;
    }
    sendEvent({
      type: MSG.AGENT_FETCH,
      requestId: randomId('r-'),
      // New clients send itemId (cross-platform); older agents key on tweetId.
      itemId: target.id,
      tweetId: target.platform === 'x' ? target.rawId : '',
      mode: 'play',
    });
    setStatus(
      roleRef.current === 'viewer'
        ? `已把${target.platform === 'youtube' ? ' YouTube 视频' : '链接'}交给电脑端解析`
        : target.platform === 'youtube' ? '已请求电脑端解析 YouTube 视频' : '已请求电脑端解析',
    );
  }

  async function addLinksToQueue() {
    if (actionBusyRef.current) return;
    const targets = extractMediaTargets(bulkLinks, { defaultPlatform });
    if (!targets.length) { setDialogError('没有识别到视频，请粘贴支持站点的完整播放页链接'); return; }
    if (!agentConnectedRef.current && !localSolo) { setDialogError('请先连接电脑端再解析链接'); return; }
    actionBusyRef.current = true;
    setBulkBusy(true);
    setDialogError('');
    let sent = 0;
    try {
      for (const target of targets) {
        if (localSolo && !agentConnectedRef.current) {
          const item = target.platform !== 'x' && cleanFeedItem(target);
          if (!item) break;
          const result = await sendEvent({ type: MSG.QUEUE_ADD, items: [item] });
          if (!result.ok) break;
          sent++;
          continue;
        }
        const result = await sendEvent({
          type: MSG.AGENT_FETCH,
          requestId: randomId('r-'),
          itemId: target.id,
          tweetId: target.platform === 'x' ? target.rawId : '',
          mode: 'append',
        });
        if (!result.ok) break;
        sent++;
      }
      if (sent === targets.length) {
        setBulkLinks('');
        setBulkOpen(false);
        setStatus(agentConnectedRef.current ? `已发送 ${sent} 条解析请求，成功解析后会加入队列` : `已加入本机队列，共 ${sent} 条`);
      } else {
        setBulkLinks(targets.slice(sent).map(t => t.id).join('\n'));
        setDialogError(`已处理 ${sent} 条，其余链接请在电脑端连接后重试`);
      }
    } finally {
      actionBusyRef.current = false;
      setBulkBusy(false);
    }
  }

  return {
    bulkOpen,
    setBulkOpen,
    bulkBusy,
    bulkLinks,
    setBulkLinks,
    dialogError,
    setDialogError,
    confirmation,
    setConfirmation,
    confirmBusy,
    queueManaging,
    setQueueManaging,
    tweetId,
    setTweetId,
    playFavorite,
    queueFavorite,
    useFavoritesAsQueue,
    confirmQueueAction,
    manageQueue,
    queueNext,
    queuePrev,
    queueJump,
    resolveTweet,
    addLinksToQueue,
  };
}
