import { useEffect, useRef, useState } from 'react';
import { enterInvitation, invitationAPI, newInvite, pendingInviteKey, prepareInvitation, readPendingInvite } from '../invitations.js';
import { sealInviteQueue } from './invite-queue.js';

export function useSoloInvitation(account, enabled, readSnapshot, queue, playback, onError) {
  const [pending, setPending] = useState(() => enabled ? readPendingInvite(account.user.id) : null);
  const creating = useRef(null);
  const synchronize = useRef(null);
  const last = useRef({});
  const latest = useRef(null);
  latest.current = { readSnapshot, onError };
  const cacheKey = pendingInviteKey(account.user.id);

  async function save(invite, snapshot) {
    const envelopes = await sealInviteQueue(invite, snapshot);
    const state = await invitationAPI(account, invite.id, { method: 'PUT', body: {
      roomId: invite.roomId, envelopes, ...(invite.wrappedKey ? { wrappedKey: invite.wrappedKey } : {}),
    } });
    last.current = { items: snapshot.items, playback: snapshot.playback };
    return state;
  }

  async function open() {
    if (pending) return synchronize.current?.();
    if (creating.current) return creating.current;
    const work = async () => {
      for (let attempt = 0; attempt < 3; attempt++) {
        const invite = await prepareInvitation(newInvite());
        try {
          await save(invite, latest.current.readSnapshot());
          sessionStorage.setItem(cacheKey, JSON.stringify(invite));
          setPending(invite);
          return;
        } catch (error) {
          if (error.code !== 'room_id_taken' || attempt === 2) throw error;
        }
      }
    };
    creating.current = work();
    try { await creating.current; } finally { creating.current = null; }
  }

  useEffect(() => {
    if (!enabled || !pending) return;
    let stopped = false, running = null;
    async function check() {
      const result = await invitationAPI(account, pending.id);
      if (stopped) return;
      if (result.state === 'active') {
        sessionStorage.removeItem(cacheKey);
        enterInvitation(pending);
        return;
      }
      const snapshot = latest.current.readSnapshot();
      if (snapshot.items === last.current.items && snapshot.playback === last.current.playback) return;
      const update = await save(pending, snapshot);
      if (!stopped && update.state === 'active') {
        sessionStorage.removeItem(cacheKey);
        enterInvitation(pending);
      }
    }
    function sync() {
      if (running) return running;
      running = check().catch(error => {
        if (stopped || error.name === 'AbortError') return;
        if (error.status === 404 || error.status === 410) {
          sessionStorage.removeItem(cacheKey);
          setPending(null);
        }
        latest.current.onError(error.message);
      }).finally(() => { running = null; });
      return running;
    }
    synchronize.current = sync;
    const timer = setInterval(sync, 3000);
    window.addEventListener('pageshow', sync);
    document.addEventListener('visibilitychange', sync);
    return () => {
      stopped = true;
      synchronize.current = null;
      clearInterval(timer);
      window.removeEventListener('pageshow', sync);
      document.removeEventListener('visibilitychange', sync);
    };
  }, [enabled, pending, account.token, cacheKey]);
  useEffect(() => { void synchronize.current?.(); }, [pending, queue, playback]);
  return {
    open,
    url: pending ? location.origin + '/i/' + pending.id + '#k=' + encodeURIComponent(pending.key) : '',
  };
}
