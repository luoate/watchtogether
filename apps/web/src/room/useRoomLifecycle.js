// Room lifecycle: joining and reconnecting the socket, intent stamping, the
// encrypted durable send path, ephemeral signals (status + recovery), and the
// two playback broadcasts. Room keeps its state setters, queue and status
// line; the hook is handed them and reads live values through depsRef.
import { useEffect, useRef } from 'react';
import { MAX_QUEUE_ITEMS, MSG, randomId } from '@wt/shared';
import { pollingRoom } from '@wt/shared';
import { sendRoomEvent } from '../interaction.js';
import { SERVER_URL } from '../config.js';
import { roomPositionMs } from '../playback-clock.js';
import { clockIsFresh } from '../playback-sync.js';
import {
  RECOVERY_MS,
  SYNC_PROTOCOL,
  acceptIntent,
  bufferedAhead,
  eventFields,
  generationOf,
  mediaReady,
  readinessDecision,
  recoveryWins,
  serialIngress,
} from '../room-sync.js';
import { sanitizeItems } from './sanitize.js';
import { useSoloSession } from './useSoloSession.js';

export function useRoomLifecycle(deps) {
  const depsRef = useRef(deps);
  depsRef.current = deps;
  useSoloSession(deps.localSolo, deps.account, depsRef);

  const autoJoinKeyRef = useRef('');
  const sendChainRef = useRef(Promise.resolve());
  const signalIngressRef = useRef(serialIngress());
  const signalSeenRef = useRef(new Map());
  const signalBusyRef = useRef(false);
  const statusSentRef = useRef({ at: 0, key: '' });
  const clientSeqRef = useRef(Number(sessionStorage.getItem('wt:clientSeq') || 0));

  function retryRoomConnection() {
      const {
        roomClosedRef, socketRef, setRoomState, setJoinConnecting, pingClock, warmClock,
      } = depsRef.current;
    if (roomClosedRef.current) return;
    const socket = socketRef.current;
    if (socket?.active) {
      setRoomState('reconnecting');
      setJoinConnecting(true);
      socket.connect?.();
      warmClock();
      return;
    }
    socketRef.current?.disconnect();
    socketRef.current = null;
    autoJoinKeyRef.current = '';
    joinRoom();
  }

  function joinRoom() {
    const {
      name, roomId, account, roleRef,
      cipherRef, socketRef, roomClosedRef, joinedRef, clientIdRef, sessionIdRef,
      clockSampleAtRef, clockSamplesRef, clockPingRef, replayingRef,
      agentConnectedRef, presenceUsersRef, peerSeenRef, playbackRef,
      pingClock, warmClock, handleEnvelope, applyPlayback, scheduleSeenBroadcast,
      setStatus, setRoomState, setJoinConnecting, setClockState, setJoined,
      setParticipants, setAgentConnected, envelopeLog,
    } = depsRef.current;
    if (!cipherRef.current) {
      setStatus('房间密钥尚未准备好');
      return;
    }
    if (socketRef.current?.active) return;

    socketRef.current?.disconnect();
    const socket = pollingRoom(SERVER_URL);
    socketRef.current = socket;
    clockSampleAtRef.current = 0;
    clockSamplesRef.current = [];
    clockPingRef.current += 1;
    setJoinConnecting(true);
    setRoomState('connecting');
    setClockState('stale');
    setStatus('正在连接服务器');

    socket.on('connect', () => {
      if (socketRef.current !== socket || roomClosedRef.current) return;
      setRoomState(joinedRef.current ? 'restoring' : 'joining');
      setStatus(joinedRef.current ? '正在恢复房间状态' : '正在加入房间');
      socket.emit(
        'room:join',
        {
          roomId,
          clientId: clientIdRef.current,
          sessionId: sessionIdRef.current,
          name,
          sessionToken: account.token,
        },
        (response) => {
          if (socketRef.current !== socket || roomClosedRef.current) return;
          if (!response?.ok) {
            const messages = {
              auth_required: '登录已失效，请重新登录',
              room_private: '这是私人房间，只有创建者可以进入',
              room_full: '房间已满',
            };
            setRoomState('error');
            setStatus(`加入失败：${messages[response?.error] || response?.error || 'unknown'}`);
            setJoinConnecting(false);
            socket.disconnect();
          }
        },
      );
      warmClock();
    });

    const ingress = serialIngress();
    socket.on('room:signal', envelope => {
      void signalIngressRef.current(() => socketRef.current === socket && !roomClosedRef.current ? handleSignal(envelope) : undefined);
    });
    socket.on('room:snapshot', (snapshot) => {
      void ingress(async () => {
      if (socketRef.current !== socket || roomClosedRef.current) return;
      socket.signalSupported = snapshot.signalSupported === true;
      for (const signal of snapshot.signals || []) void signalIngressRef.current(() => handleSignal(signal));
      const restoring = joinedRef.current;
      setRoomState(restoring ? 'restoring' : 'joining');
      setJoinConnecting(true);
      setParticipants(snapshot.participants || []);
      agentConnectedRef.current = Boolean(snapshot.agentConnected);
      setAgentConnected(Boolean(snapshot.agentConnected));
      envelopeLog.reset(snapshot.envelopes);
      replayingRef.current = true;
      const sorted = [...(snapshot.envelopes || [])].sort((a, b) => a.seq - b.seq);
      try {
      for (const envelope of sorted) {
        if (socketRef.current !== socket || roomClosedRef.current) return;
        await handleEnvelope(envelope);
      }
      } finally { replayingRef.current = false; }
      if (socketRef.current !== socket || roomClosedRef.current) return;
      await requestRecovery(snapshot.participants);
      if (socketRef.current !== socket || roomClosedRef.current) return;
      joinedRef.current = true;
      setJoined(true);
      setJoinConnecting(false);
      setRoomState('connected');
      clockSampleAtRef.current = 0;
      setClockState('stale');
      setStatus(
        snapshot.agentConnected || roleRef.current === 'host'
          ? '已加入房间'
          : '已加入房间，等待电脑端上线',
      );
      warmClock();
      applyPlayback(playbackRef.current);
      scheduleSeenBroadcast(500);
      }).catch(() => { replayingRef.current = false; setStatus('房间状态恢复失败，请重试连接'); });
    });

    socket.on('room:msg', (envelope) => {
      void ingress(async () => {
      if (socketRef.current !== socket || roomClosedRef.current) return;
      envelopeLog.push(envelope);
      await handleEnvelope(envelope);
      }).catch(() => setStatus('房间消息恢复失败'));
    });

    socket.on('room:mode', mode => {
      if (socketRef.current === socket && mode === 'shared') depsRef.current.markShared();
    });

    socket.on('presence:update', (nextParticipants) => {
      if (socketRef.current !== socket || roomClosedRef.current) return;
      const list = Array.isArray(nextParticipants) ? nextParticipants : [];
      setParticipants(list);
      const viewers = new Map();
      for (const participant of list) {
        if (participant.isComputer) continue;
        viewers.set(participant.userId || participant.clientId, participant);
      }
      const userIds = new Set(viewers.keys());
      const known = presenceUsersRef.current;
      let changed = userIds.size !== known.size;
      if (!changed) {
        for (const id of userIds) {
          if (!known.has(id)) { changed = true; break; }
        }
      }
      presenceUsersRef.current = userIds;
      const clientIds = new Set(list.map(participant => participant.clientId).filter(Boolean));
      for (const id of [...peerSeenRef.current.keys()]) {
        if (!clientIds.has(id)) peerSeenRef.current.delete(id);
      }
      if (changed) scheduleSeenBroadcast(700);
    });

    socket.on('agent:status', (nextStatus) => {
      if (socketRef.current !== socket || roomClosedRef.current) return;
      agentConnectedRef.current = Boolean(nextStatus?.connected);
      setAgentConnected(Boolean(nextStatus?.connected));
      const label = '电脑端';
      setStatus(nextStatus?.connected ? `${label}已连接` : `${label}已断开`);
    });

    socket.on('room:reconnecting', () => {
      if (socketRef.current !== socket || roomClosedRef.current) return;
      setRoomState('reconnecting');
      setClockState('stale');
      setJoinConnecting(false);
      setStatus('正在重连房间');
    });

    socket.on('room:recovered', () => {
      if (socketRef.current !== socket || roomClosedRef.current) return;
      setRoomState('connected');
      setJoinConnecting(false);
      clockSampleAtRef.current = 0;
      setClockState('stale');
      setStatus('房间连接已恢复');
      void ingress(async () => { await requestRecovery(); warmClock(); applyPlayback(playbackRef.current); });
    });

    socket.on('room:closed', (payload) => {
      if (socketRef.current !== socket) return;
      handleRoomClosed(
        payload?.reason === 'owner_closed'
          ? '房间已被房主销毁'
          : payload?.reason === 'idle_timeout'
            ? '房间暂停或无人活动超过 30 分钟，已自动销毁'
            : payload?.reason === 'expired_or_deleted' ? '房间已过期或被销毁' : '房间已结束',
      );
    });

    socket.on('disconnect', () => {
      if (socketRef.current !== socket || roomClosedRef.current) return;
      setClockState('stale');
      if (joinedRef.current && socket.active !== false) {
        setRoomState('reconnecting');
        setStatus('正在重连房间');
      } else if (!joinedRef.current) {
        setRoomState('error');
        setStatus('与服务器断开');
      }
    });

    socket.on('connect_error', (err) => {
      if (socketRef.current !== socket || roomClosedRef.current) return;
      setClockState('stale');
      setRoomState(joinedRef.current ? 'reconnecting' : 'error');
      setStatus(`连接失败：${err.message}`);
    });
  }

  function stampIntent(event) {
    const { currentItemRef, futureStartRef, waitRef, intentClockRef, roomSyncRef } = depsRef.current;
    const fields = eventFields(event, currentItemRef.current?.id || '');
    if (!fields.length || event.version) return event;
    if (fields.some(field => field !== 'queue')) {
      clearTimeout(futureStartRef.current);
      waitRef.current = null;
    }
    const version = intentClockRef.current.next();
    const generation = fields.includes('selection') ? generationOf(version) : roomSyncRef.current.generation;
    const next = { ...event, version, generation };
    acceptIntent(roomSyncRef.current, next, { local: true, currentItemId: currentItemRef.current?.id || '' });
    return next;
  }

  async function sendSignal(event, slot) {
    const { socketRef, cipherRef, roomClosedRef, clientIdRef, sessionIdRef } = depsRef.current;
    const socket = socketRef.current;
    const cipher = cipherRef.current;
    if (!socket?.connected || !socket.signalSupported || !cipher || roomClosedRef.current) return false;
    try {
      const payload = { ...event, protocol: SYNC_PROTOCOL };
      // Base64 ciphertext + IV/AAD/envelope overhead must fit the 64KiB wire cap.
      if (new TextEncoder().encode(JSON.stringify(payload)).length > 46000) return false;
      const seq = ++clientSeqRef.current;
      sessionStorage.setItem('wt:clientSeq', String(seq));
      const envelope = await cipher.seal(clientIdRef.current, seq, payload, { channel: 'signal', slot, sessionId: sessionIdRef.current });
      if (socket !== socketRef.current || roomClosedRef.current) return false;
      return await new Promise(resolve => {
        let finished = false;
        const finish = ok => { if (finished) return; finished = true; clearTimeout(timer); resolve(ok); };
        const timer = setTimeout(() => { socket.signalSupported = false; finish(false); }, 1800);
        const result = socket.emit('room:signal', envelope, ack => {
          if (!ack?.ok) socket.signalSupported = false;
          finish(Boolean(ack?.ok));
        });
        if (result?.then) result.then(ack => { if (ack && !ack.ok) socket.signalSupported = false; finish(ack?.ok !== false); }, () => { socket.signalSupported = false; finish(false); });
      });
    } catch { return false; }
  }

  // A joining client needs the playing item and the pending tail; the played
  // prefix is only history. Sending all 20 kept entries would push a large
  // queue past the 46KB signal cap, so recovery carries the last 10.
  const RECOVERY_PLAYED_ITEMS = 10;
  // How long to wait for the remaining peers after the first reply landed.
  const RECOVERY_EARLY_MS = 250;

  function recoveryBundle() {
    const { queueRef, queueCursorRef, playbackRef, roomSyncRef } = depsRef.current;
    const items = queueRef.current;
    const index = queueCursorRef.current;
    const drop = Math.max(0, index - RECOVERY_PLAYED_ITEMS);
    return { items: drop ? items.slice(drop) : items, index: index - drop,
      playback: playbackRef.current && { ...playbackRef.current, generation: roomSyncRef.current.generation },
      generation: roomSyncRef.current.generation, versions: { ...roomSyncRef.current.versions } };
  }

  async function requestRecovery(snapshotParticipants) {
    const {
      socketRef, roomClosedRef, roomSyncRef, recoveryRef, clientIdRef, sessionIdRef,
      intentClockRef, commitQueue, queueCursorRef, setQueueCursor, currentItemRef,
      setCurrentItem, playbackRef, setPlayback, showItem, setStatus, serverNow,
      participantsRef,
    } = depsRef.current;
    if (!socketRef.current?.signalSupported) return;
    const self = `${clientIdRef.current}/${sessionIdRef.current}`;
    const members = snapshotParticipants ?? participantsRef.current;
    const peerCount = members.filter(p => `${p.clientId}/${p.sessionId}` !== self).length;
    // After replaying a solo snapshot there is nobody else to answer.
    if (Array.isArray(snapshotParticipants) && peerCount === 0) return;
    const pending = { requestId: randomId('sync-'), revision: roomSyncRef.current.revision, best: null, responses: 0 };
    recoveryRef.current = pending;
    pending.expected = Math.max(1, peerCount);
    // Any joined viewer may answer. Stop waiting as soon as everyone replied,
    // or shortly after the first reply arrives, instead of always burning the
    // full window — a two-person room reconnects in a few hundred milliseconds.
    const settled = new Promise(resolve => {
      pending.finish = () => {
        if (pending.done) return;
        pending.done = true;
        clearTimeout(pending.quietTimer);
        clearTimeout(pending.deadlineTimer);
        resolve();
      };
    });
    pending.deadlineTimer = setTimeout(pending.finish, RECOVERY_MS);
    await sendSignal({ type: 'SYNC_REQUEST', requestId: pending.requestId, targetClient: clientIdRef.current, targetSession: sessionIdRef.current }, 'request');
    await settled;
    if (recoveryRef.current !== pending || roomClosedRef.current) return;
    recoveryRef.current = null;
    const state = pending.best;
    if (state && recoveryWins(roomSyncRef.current, state, pending.revision, MAX_QUEUE_ITEMS)) {
      const items = sanitizeItems(state.items, MAX_QUEUE_ITEMS);
      if (items.length !== state.items.length) return;
      if (state.playback && (typeof state.playback.paused !== 'boolean' || !Number.isFinite(state.playback.rate) || state.playback.rate < 0.5 || state.playback.rate > 2 || state.playback.positionMs < 0)) return;
      Object.values(state.versions).forEach(v => intentClockRef.current.observe(v));
      roomSyncRef.current.versions = state.versions;
      roomSyncRef.current.generation = state.generation;
      if (!state.playback) { commitQueue([]); queueCursorRef.current = -1; setQueueCursor(-1); currentItemRef.current = null; setCurrentItem(null); playbackRef.current = null; setPlayback(null); return; }
      // Land on the room's live position from the first frame instead of
      // flashing 0:00 before the correction loop catches up.
      showItem(items, state.index, {
        paused: true,
        generation: state.generation,
        anchorServerMs: state.playback.anchorServerMs,
        initialPositionMs: roomPositionMs(state.playback, serverNow()),
      });
      playbackRef.current = state.playback;
      setPlayback(state.playback);
    } else if (!currentItemRef.current) setStatus('恢复窗口结束，房间播放状态未知');
  }

  async function handleSignal(envelope) {
    const {
      cipherRef, serverNow, joinedRef, replayingRef, recoveryRef, roomSyncRef,
      clientIdRef, sessionIdRef, peerStatusRef, setPeerStatusTick,
    } = depsRef.current;
    if (!envelope || !cipherRef.current || envelope.expiresAt <= serverNow() || envelope.expiresAt > envelope.serverTime + 10000) return;
    const key = `${envelope.senderId}/${envelope.sessionId}/${envelope.slot}`;
    if ((signalSeenRef.current.get(key) || 0) >= envelope.clientSeq) return;
    try {
      const event = await cipherRef.current.open(envelope, { channel: 'signal' });
      if (event.protocol !== SYNC_PROTOCOL || envelope.expiresAt <= serverNow()) return;
      signalSeenRef.current.set(key, envelope.clientSeq);
      if (signalSeenRef.current.size > 200) signalSeenRef.current.delete(signalSeenRef.current.keys().next().value);
      if (event.type === 'STATUS' && envelope.slot === 'status') {
        peerStatusRef.current.set(envelope.senderId, { status: event, serverTime: envelope.serverTime, expiresAt: envelope.expiresAt, sessionId: envelope.sessionId });
        setPeerStatusTick(n => n + 1);
      } else if (event.type === 'SYNC_REQUEST' && envelope.slot === 'request' && joinedRef.current && !replayingRef.current
        && !(envelope.senderId === clientIdRef.current && envelope.sessionId === sessionIdRef.current)
        && event.targetClient === envelope.senderId && event.targetSession === envelope.sessionId) {
        const response = { type: 'SYNC_STATE', requestId: event.requestId, targetClient: event.targetClient, targetSession: event.targetSession, state: recoveryBundle() };
        if (new TextEncoder().encode(JSON.stringify(response)).length > 46000) {
          void sendSignal({ ...response, state: undefined, unavailable: 'too-large' }, 'response');
        } else void sendSignal(response, 'response');
      } else if (event.type === 'SYNC_STATE' && envelope.slot === 'response') {
        const pending = recoveryRef.current;
        if (!pending || event.requestId !== pending.requestId || event.targetClient !== clientIdRef.current || event.targetSession !== sessionIdRef.current) return;
        if (recoveryWins(roomSyncRef.current, event.state, pending.revision, MAX_QUEUE_ITEMS)
          && (!pending.best || recoveryWins({ ...roomSyncRef.current, versions: pending.best.versions }, event.state, pending.revision, MAX_QUEUE_ITEMS))) pending.best = event.state;
        pending.responses = (pending.responses || 0) + 1;
        if (pending.responses >= (pending.expected || 1)) pending.finish?.();
        else if (!pending.quietTimer) pending.quietTimer = setTimeout(() => pending.finish?.(), RECOVERY_EARLY_MS);
      }
    } catch { /* Ephemeral corruption must not poison durable replay. */ }
  }

  function publishStatus() {
    const {
      soloRoomRef, joinedRef, replayingRef, socketRef, roomClosedRef, videoRef,
      roomSyncRef, serverNow, localPlaybackEnabledRef, currentItemRef,
      clockSampleAtRef, bufferingRef, autoplayBlockedRef, expectedSourceRef,
      playbackRef, recoveryRef,
    } = depsRef.current;
    if (soloRoomRef.current) return;
    if (!joinedRef.current || replayingRef.current || signalBusyRef.current || !socketRef.current?.signalSupported || roomClosedRef.current) return;
    const video = videoRef.current;
    const state = roomSyncRef.current;
    const now = serverNow();
    const event = { type: 'STATUS', enabled: localPlaybackEnabledRef.current, visible: !document.hidden,
      restored: !recoveryRef.current, generation: state.generation, itemId: currentItemRef.current?.id || '',
      playbackVersion: state.versions.playback, positionMs: (video?.currentTime || 0) * 1000, sampleAt: now,
      clockFresh: clockIsFresh(clockSampleAtRef.current, Date.now()), paused: video?.paused ?? true,
      buffering: bufferingRef.current, gesture: autoplayBlockedRef.current, error: Boolean(video?.error),
      bufferedAhead: video ? bufferedAhead(video) : 0,
      ready: localPlaybackEnabledRef.current && !document.hidden && mediaReady(video, expectedSourceRef.current, autoplayBlockedRef.current, roomPositionMs(playbackRef.current, now) / 1000) };
    const key = [
      event.enabled, event.visible, event.restored, event.generation,
      event.itemId, event.playbackVersion, event.clockFresh, event.paused,
      event.buffering, event.gesture, event.error, event.ready,
    ].join('\u0001');
    const last = statusSentRef.current;
    if (now - last.at < 500 || (key === last.key && now - last.at < 3000)) return;
    statusSentRef.current = { at: now, key };
    signalBusyRef.current = true;
    void sendSignal(event, 'status').finally(() => { signalBusyRef.current = false; });
  }

  function tickCoordination() {
    const {
      soloRoomRef, waitRef, roomClosedRef, localPlaybackEnabledRef, replayingRef,
      roomSyncRef, clientIdRef, sessionIdRef, serverNow, participantsRef,
      peerStatusRef, completedAdvancesRef, clockRttRef,
    } = depsRef.current;
    if (soloRoomRef.current) return;
    const wait = waitRef.current;
    if (!wait || roomClosedRef.current || !localPlaybackEnabledRef.current || document.hidden || replayingRef.current) return;
    if (wait.generation !== roomSyncRef.current.generation) { waitRef.current = null; return; }
    const self = `${clientIdRef.current}/${sessionIdRef.current}`;
    const expiredFallback = serverNow() >= wait.deadline + 5000
      && wait.eligible.filter(key => participantsRef.current.some(p => `${p.clientId}/${p.sessionId}` === key)).sort()[0] === self;
    if (expiredFallback || readinessDecision(wait, peerStatusRef.current, participantsRef.current, serverNow(), self)) {
      waitRef.current = null;
      completedAdvancesRef.current.add(wait.advanceId);
      if (completedAdvancesRef.current.size > 100) completedAdvancesRef.current.delete(completedAdvancesRef.current.values().next().value);
      broadcastPlayback({ paused: false, positionMs: 0, advanceId: wait.advanceId,
        anchorServerMs: serverNow() + Math.min(1000, Math.max(250, clockRttRef.current * 2)) });
    }
  }

  function sendEvent(event, validate = () => true) {
    const { cipherRef, socketRef, roomClosedRef, clientIdRef, setStatus, waitRef } = depsRef.current;
    event = stampIntent(event);
    if (depsRef.current.localSolo) {
      const session = socketRef.current;
      if (!session?.connected) return Promise.resolve({ ok: false, message: '单人观看尚未就绪' });
      return session.sendLocal(event, validate).then(result => {
        if (!result.ok) setStatus(result.message);
        return result;
      });
    }
    const cipher = cipherRef.current;
    const socket = socketRef.current;
    const send = () => sendRoomEvent({
      event, cipher, socket, validate,
      isCurrent: () => socketRef.current === socket && cipherRef.current === cipher && !roomClosedRef.current,
      seal: async () => {
        clientSeqRef.current += 1;
        sessionStorage.setItem('wt:clientSeq', String(clientSeqRef.current));
        return cipher.seal(clientIdRef.current, clientSeqRef.current, event);
      },
    });
    const result = sendChainRef.current.then(send, send).then(outcome => {
      if (!outcome.ok) {
        setStatus(outcome.message);
        if (event.advance && waitRef.current?.advanceId === event.advance.advanceId) {
          waitRef.current = null;
          void requestRecovery();
        }
      }
      return outcome;
    });
    sendChainRef.current = result;
    return result;
  }

  function broadcastPlayback(patch = {}) {
    const {
      videoRef, playbackRef, currentItemRef, localPlaybackEnabledRef, serverNow,
      clientIdRef, localAnchorRef, setPlayback, applyPlayback,
    } = depsRef.current;
    const video = videoRef.current;
    const current = playbackRef.current;
    if (!current || !currentItemRef.current) return;
    const intent = stampIntent({ type: MSG.PLAYBACK });
    const next = {
      ...current,
      ...intent,
      positionMs: Math.round(video && localPlaybackEnabledRef.current
        ? video.currentTime * 1000 : roomPositionMs(current, serverNow())),
      anchorServerMs: serverNow(),
      updatedBy: clientIdRef.current,
      ...patch,
    };
    playbackRef.current = next;
    localAnchorRef.current = { at: Date.now(), anchorServerMs: next.anchorServerMs };
    setPlayback(next);
    applyPlayback(next);
    return sendEvent({ type: MSG.PLAYBACK, ...next });
  }

  function sendSeek(positionSeconds) {
    const {
      playbackRef, serverNow, clientIdRef, localAnchorRef, setPlayback,
      setPositionMs, applyPlayback, seekBroadcastTimerRef,
    } = depsRef.current;
    const current = playbackRef.current;
    if (!current) return;
    const intent = stampIntent({ type: MSG.PLAYBACK });
    const next = {
      ...current,
      ...intent,
      positionMs: Math.round(Math.max(0, positionSeconds) * 1000),
      anchorServerMs: serverNow(),
      updatedBy: clientIdRef.current,
    };
    playbackRef.current = next;
    localAnchorRef.current = { at: Date.now(), anchorServerMs: next.anchorServerMs };
    setPlayback(next);
    setPositionMs(next.positionMs);
    // Reconcile the local video with the merged room state. A remote play/pause
    // stashed mid-drag lives in `next`; it must drive this device too, not just
    // survive in the broadcast. With drift ~0 after the explicit seek this is a
    // no-op save for the pause/play itself.
    applyPlayback(next);
    // Coalesce the room broadcast: a fast scrub or key-repeat seeking lands
    // locally each step, but the room needs one PLAYBACK carrying the last
    // landed position rather than a flood of intermediate seeks.
    if (seekBroadcastTimerRef.current) clearTimeout(seekBroadcastTimerRef.current);
    seekBroadcastTimerRef.current = setTimeout(() => {
      seekBroadcastTimerRef.current = null;
      const latest = playbackRef.current;
      if (latest !== next) return;
      // An explicit seek is followed immediately by every viewer instead of
      // waiting for the loose drift thresholds.
      sendEvent({ type: MSG.PLAYBACK, ...latest, seek: true });
    }, 220);
  }

  function handleRoomClosed(message = '房间已结束') {
    const {
      roomId, futureStartRef, waitRef, recoveryRef, roomClosedRef, joinedRef,
      socketRef, setRoomClosed, setJoined, setJoinConnecting, setRoomState,
      setClockState, setStatus, setTheater, setOwnerToken,
    } = depsRef.current;
    clearTimeout(futureStartRef.current);
    waitRef.current = null;
    recoveryRef.current = null;
    if (roomClosedRef.current) return;
    roomClosedRef.current = true;
    joinedRef.current = false;
    setRoomClosed(true);
    setJoined(false);
    setJoinConnecting(false);
    setRoomState('closed');
    setClockState('stale');
    setStatus(message);
    try {
      socketRef.current?.disconnect();
    } catch {
      // Ignore.
    }
    const doc = document;
    const active = doc.fullscreenElement || doc.webkitFullscreenElement;
    if (active) {
      const exit = doc.exitFullscreen || doc.webkitExitFullscreen;
      try {
        const result = exit?.call(doc);
        if (result?.catch) result.catch(() => {});
      } catch {
        // Ignore; the fullscreenchange listener settles the state.
      }
    }
    setTheater(false);
    sessionStorage.removeItem(`wt:key:${roomId}`);
    localStorage.removeItem(`wt:owner:${roomId}`);
    setOwnerToken('');
  }

  // Re-entering a room URL after reload is enough to reconnect. Private rooms
  // only do this when the invitation supplied (or the user entered) a key.
  const { keyReady, roomKey, roomId, joined, roomClosed } = deps;
  useEffect(() => {
    if (!keyReady || !roomKey || joined || roomClosed) return;
    const marker = `${roomId}:${roomKey}`;
    if (autoJoinKeyRef.current === marker) return;
    autoJoinKeyRef.current = marker;
    joinRoom();
  }, [keyReady, roomKey, roomId, joined, roomClosed]);

  return {
    joinRoom,
    retryRoomConnection,
    stampIntent,
    sendEvent,
    broadcastPlayback,
    sendSeek,
    publishStatus,
    tickCoordination,
    handleRoomClosed,
  };
}
