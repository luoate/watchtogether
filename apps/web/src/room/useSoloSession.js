import { useEffect } from 'react';
import { MSG } from '@wt/shared';
import { createSoloResolver } from '../solo-resolver.js';
import { sanitizeItems } from './sanitize.js';

const resolverRequests = new Set([
  MSG.AGENT_FETCH, MSG.FEED_REQUEST, MSG.SEARCH_REQUEST, MSG.RECOMMEND_REQUEST, MSG.FOLLOW_REQUEST, MSG.LIKE_SET,
]);

export function useSoloSession(enabled, account, depsRef) {
  useEffect(() => {
    if (!enabled) return;
    const deps = depsRef.current;
    const storageKey = 'wt:solo-playback:' + account.user.id;
    const self = deps.clientIdRef.current;
    let sequence = 0;
    let active = true;
    const receive = (event, senderId) => {
      if (!active) return;
      const envelope = { senderId, clientSeq: ++sequence, serverTime: Date.now() };
      depsRef.current.handleEvent(envelope, event, senderId + ':' + sequence);
    };
    const resolver = createSoloResolver({
      account,
      onEvent: event => receive(event, 'agent'),
      onConnection(value) {
        if (!active) return;
        deps.agentConnectedRef.current = value;
        deps.setAgentConnected(value);
      },
    });
    const session = {
      active: true, connected: true,
      emit(type, payload, reply) {
        if (type === 'time:ping') reply?.({ tServer: Date.now() });
      },
      async sendLocal(event, validate) {
        if (!active || !validate()) return { ok: false, message: '播放状态已变化，请重试' };
        try {
          receive(event, self);
          if (resolverRequests.has(event.type)) await resolver.send(event);
          return { ok: true };
        } catch (error) {
          return { ok: false, message: error.message || '电脑端请求失败' };
        }
      },
      disconnect() {
        if (!active) return;
        active = false;
        session.active = false;
        session.connected = false;
        resolver.close();
      },
    };
    deps.socketRef.current = session;
    deps.joinedRef.current = true;
    deps.setJoined(true);
    deps.setJoinConnecting(false);
    deps.setRoomState('connected');
    deps.setParticipants([{ clientId: self, sessionId: deps.sessionIdRef.current, userId: account.user.id, name: account.user.displayName }]);
    if (!deps.queueRef.current.length) {
      try {
        const saved = JSON.parse(localStorage.getItem(storageKey) || 'null');
        const items = sanitizeItems(saved?.items, 200);
        const index = items.findIndex(item => item.id === saved?.itemId);
        if (index >= 0) deps.showItem(items, index, { paused: true, initialPositionMs: saved.positionMs });
      } catch { /* A new session can start with an empty queue. */ }
    }
    let previous;
    function save() {
      const d = depsRef.current;
      const snapshot = JSON.stringify({
        items: d.queueRef.current, itemId: d.currentItemRef.current?.id || '',
        positionMs: Math.round(d.currentPosition() * 1000),
      });
      if (snapshot === previous) return;
      try { localStorage.setItem(storageKey, snapshot); previous = snapshot; } catch { /* Playback still works without storage. */ }
    }
    const timer = setInterval(save, 4000);
    window.addEventListener('pagehide', save);
    document.addEventListener('visibilitychange', save);
    return () => {
      save();
      clearInterval(timer);
      window.removeEventListener('pagehide', save);
      document.removeEventListener('visibilitychange', save);
      session.disconnect();
      if (deps.socketRef.current === session) deps.socketRef.current = null;
    };
  }, [enabled, account.token, account.user.id, depsRef]);
}
