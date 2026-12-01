// Dependency-free HTTPS transport shared by the page and MV3 extension.

// A room with nobody else in it does not need a 1s heartbeat. Back off while
// alone so idle rooms cost a fraction of the D1 reads; a second participant
// snaps back to 1s so a peer's pause still lands within one interval.
const IDLE_DELAYS = [1000, 2000, 3000];
const HIDDEN_DELAY_MS = 5000;
// Just after the room produces a message (a switch, pause, scrub or chat) the
// other viewers are about to act too, so poll faster for a short window
// instead of making every follow-up wait out the full second.
const BURST_DELAY_MS = 350;
const BURST_MS = 5000;

export class PollSession {
  constructor(base, input, handlers = {}) {
    this.base = base.replace(/\/$/, '');
    this.input = input;
    this.handlers = handlers;
    // The browser and extension use the page's fetch; the daemon injects one
    // that can follow its proxy, since Node's fetch cannot. Wrap globalThis.fetch
    // so calling `this.fetch(...)` never loses the Window receiver in browsers.
    this.fetch = handlers.fetch || ((...args) => globalThis.fetch(...args));
    this.active = true;
    this.connected = false;
    this.cursor = 0;
    this.token = '';
    this.queue = Promise.resolve();
    this.controller = new AbortController();
    this.recoveryPending = false;
    this.idlePolls = 0;
    this.burstUntil = 0;
    this.wakeRequested = false;
    this.hidden = typeof document !== 'undefined' && document.visibilityState === 'hidden';
    if (typeof document !== 'undefined') {
      this.onVisibility = () => {
        const hidden = document.visibilityState === 'hidden';
        if (hidden === this.hidden) return;
        this.hidden = hidden;
        // Coming back to the tab should sync at once instead of waiting out a
        // backoff earned while hidden.
        if (!hidden) { this.idlePolls = 0; this.wake(); }
      };
      document.addEventListener('visibilitychange', this.onVisibility);
    }
    this.loop();
  }
  async request(action, data, method = 'POST') {
    const timeout = AbortSignal.timeout(15_000);
    const signal = AbortSignal.any ? AbortSignal.any([timeout, this.controller.signal]) : timeout;
    const response = await this.fetch(`${this.base}/api/rooms/${this.input.roomId}/${action}`, {
      method, credentials: 'include', signal,
      headers: { 'Content-Type': 'application/json', ...(this.token ? { Authorization: `Bearer ${this.token}` } : {}) },
      ...(method === 'GET' ? {} : { body: JSON.stringify(data || {}) }),
    });
    let result;
    try { result = await response.json(); } catch { throw new Error('服务器未返回 JSON，请先在浏览器登录站点'); }
    if (!response.ok) throw Object.assign(new Error(result.error || `HTTP ${response.status}`), { status: response.status });
    if (!this.active) throw new Error('disconnected');
    return result;
  }
  async loop() {
    let delay = 1000;
    while (this.active) {
      try {
        if (!this.token) {
          const snapshot = await this.request('join', this.input);
          if (!this.active) return;
          this.token = snapshot.token;
          this.connected = true;
          if (this.hasJoined) {
            await this.handlers.update?.({ ...snapshot, envelopes: snapshot.envelopes.filter(e => e.seq > this.cursor) });
            this.handlers.reconnect?.();
            this.recoveryPending = false;
          } else {
            await this.handlers.join?.(snapshot);
            this.hasJoined = true;
          }
          this.cursor = snapshot.envelopes.at(-1)?.seq || this.cursor;
        }
        if (!this.active) return;
        const update = await this.request(`poll?after=${this.cursor}`, null, 'GET');
        if (!this.active) return;
        const recovered = !this.connected;
        this.connected = true;
        await this.handlers.update?.(update);
        this.cursor = update.envelopes.at(-1)?.seq || this.cursor;
        if (recovered) {
          this.handlers.reconnect?.();
          this.recoveryPending = false;
        }
        this.errorDelay = 1000;
        const alone = !(update.participants || []).some(p => p.clientId !== this.input.clientId);
        this.idlePolls = alone ? Math.min(this.idlePolls + 1, IDLE_DELAYS.length - 1) : 0;
        if (alone) this.burstUntil = 0;
        else if ((update.envelopes || []).length) this.burstUntil = Date.now() + BURST_MS;
        delay = IDLE_DELAYS[this.idlePolls];
        if (this.burstUntil > Date.now()) delay = Math.min(delay, BURST_DELAY_MS);
        if (this.hidden) delay = Math.max(delay, HIDDEN_DELAY_MS);
      } catch (error) {
        if (!this.active) return;
        const wasConnected = this.connected;
        this.connected = false;
        if ((wasConnected || this.hasJoined) && !this.recoveryPending) {
          this.recoveryPending = true;
          this.handlers.reconnecting?.(error);
        }
        this.handlers.error?.(error);
        if (error.status === 404 || error.status === 403 || error.status === 409) {
          this.handlers.closed?.(error);
          this.close();
          return;
        }
        if (error.status === 401) this.token = '';
        // Error backoff is independent of the idle cadence, so a reconnect
        // never inherits a slow heartbeat.
        this.errorDelay = Math.min((this.errorDelay || 1000) * 2, 10_000);
        delay = this.errorDelay;
      }
      if (!this.active) return;
      // A send landed while this poll was in flight; fetch the echo right away
      // instead of waiting out the backoff.
      if (this.wakeRequested) { this.wakeRequested = false; continue; }
      await new Promise(resolve => {
        this.wakeResolver = resolve;
        this.timer = setTimeout(() => {
          this.timer = null;
          this.wakeResolver = null;
          resolve();
        }, delay);
      });
    }
  }
  send(envelope, action = 'messages') {
    // Signals are ephemeral: one attempt, independent of history's retry queue.
    if (action === 'signals') {
      if (!this.active) return Promise.reject(new Error('disconnected'));
      return this.request('signals', envelope).then(result => { this.wake(); return result; });
    }
    if (action !== 'messages') return Promise.reject(new Error('invalid send action'));
    const task = this.queue.then(async () => {
      for (let attempt = 0; attempt < 3; attempt++) {
        if (!this.active) throw new Error('disconnected');
        try {
          const result = await this.request('messages', envelope);
          // There is now something to read back; don't sit in a backoff.
          this.wake();
          return result;
        } catch (error) {
          if (error.status && error.status < 500 || attempt === 2) throw error;
          await new Promise(resolve => setTimeout(resolve, 500 * (attempt + 1)));
        }
      }
    });
    this.queue = task.catch(() => {});
    return task;
  }
  wake() {
    if (!this.timer) { this.wakeRequested = true; return; }
    clearTimeout(this.timer);
    this.timer = null;
    const wake = this.wakeResolver;
    this.wakeResolver = null;
    wake?.();
  }
  close() {
    if (this.onVisibility && typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.onVisibility);
      this.onVisibility = null;
    }
    if (!this.active) return;
    this.active = false;
    this.connected = false;
    this.controller.abort();
    this.wake();
    if (this.token) this.fetch(`${this.base}/api/rooms/${this.input.roomId}/leave`, {
      method: 'POST', credentials: 'include', keepalive: true,
      headers: { Authorization: `Bearer ${this.token}` },
    }).catch(() => {});
  }
}

// Socket.IO-shaped adapter keeps the existing UI event handlers intact.
export function pollingRoom(base) {
  const listeners = new Map();
  let session;
  let stopped = false;
  let presence = '';
  let agent;
  const signalSequences = new Map();
  const notify = async (name, value) => {
    for (const handler of [...(listeners.get(name) || [])]) await handler(value);
  };
  const signals = async snapshot => {
    for (const envelope of snapshot.signals || []) {
      if (envelope.channel !== 'signal' || typeof envelope.senderId !== 'string'
        || typeof envelope.sessionId !== 'string' || !envelope.sessionId.trim()
        || !['status', 'request', 'response'].includes(envelope.slot)
        || !Number.isInteger(envelope.clientSeq)
        || !Number.isFinite(envelope.expiresAt)
        || (Number.isFinite(snapshot.serverTime) && envelope.expiresAt <= snapshot.serverTime)) continue;
      const key = JSON.stringify([envelope.senderId, envelope.sessionId, envelope.slot]);
      if (signalSequences.has(key) && envelope.clientSeq <= signalSequences.get(key)) continue;
      signalSequences.delete(key);
      signalSequences.set(key, envelope.clientSeq);
      // Keep replay memory bounded, without letting repeated snapshots refresh it.
      if (signalSequences.size > 1024) signalSequences.delete(signalSequences.keys().next().value);
      await notify('room:signal', envelope);
    }
  };
  let mode;
  const metadata = async snapshot => {
    if (snapshot.mode && snapshot.mode !== mode) {
      mode = snapshot.mode;
      await notify('room:mode', mode);
    }
    socket.signalSupported = snapshot.signalSupported === true;
    const next = JSON.stringify(snapshot.participants);
    if (next !== presence) { presence = next; await notify('presence:update', snapshot.participants); }
    if (agent !== snapshot.agentConnected) { agent = snapshot.agentConnected; await notify('agent:status', { connected: agent }); }
  };
  const socket = {
    active: true,
    connected: false,
    signalSupported: false,
    on(name, handler) { if (!listeners.has(name)) listeners.set(name, []); listeners.get(name).push(handler); return socket; },
    off(name, handler) { listeners.set(name, (listeners.get(name) || []).filter(fn => fn !== handler)); return socket; },
    emit(name, payload, ack) {
      if (name === 'room:signal') {
        const task = stopped || !session
          ? Promise.reject(new Error('disconnected'))
          : session.send(payload, 'signals');
        return task.then(result => {
          ack?.(result);
          return result;
        }, error => {
          if (error.status === 404) socket.signalSupported = false;
          try { ack?.({ ok: false, error: error.message }); } catch { /* Preserve the send failure. */ }
          throw error;
        });
      }
      if (name === 'room:msg') {
        const task = stopped || !session
          ? Promise.reject(new Error('disconnected'))
          : session.send(payload);
        return task.catch(async error => {
          try { await notify('connect_error', error); } catch { /* Preserve the send failure. */ }
          throw error;
        });
      }
      if (stopped) return;
      if (name === 'room:join') {
        session?.close();
        signalSequences.clear();
        socket.signalSupported = false;
        const current = new PollSession(base, { ...payload, kind: 'web' }, {
          join: async snapshot => {
            if (session !== current) return;
            socket.connected = true;
            ack?.({ ok: true });
            await metadata(snapshot);
            await notify('room:snapshot', snapshot);
            await signals(snapshot);
          },
          update: async snapshot => {
            if (session !== current) return;
            await metadata(snapshot);
            for (const e of snapshot.envelopes) await notify('room:msg', e);
            await signals(snapshot);
          },
          reconnecting: error => {
            if (session !== current) return;
            socket.connected = false;
            void notify('room:reconnecting', error);
          },
          reconnect: () => {
            if (session !== current) return;
            socket.connected = true;
            void notify('room:recovered');
          },
          error: error => {
            if (session !== current) return;
            socket.connected = false;
            void notify('connect_error', error);
          },
          closed: error => {
            if (session !== current) return;
            if (error.status === 404) {
              void notify('room:closed', { roomId: payload.roomId, reason: 'expired_or_deleted' });
            } else {
              ack?.({ ok: false, error: error.message });
            }
          },
        });
        session = current;
      } else if (name === 'agent:token:request') {
        const reply = typeof payload === 'function' ? payload : ack;
        session?.request('agent-token').then(reply).catch(error => reply?.({ ok: false, error: error.message }));
      } else if (name === 'time:ping') {
        const request = payload?.playing === true && session
          ? session.request('activity', { playing: true })
          : fetch(`${base}/api/time`, { credentials: 'include', signal: AbortSignal.timeout(5000) }).then(r => r.json());
        request.then(result => {
          if (!stopped) ack?.({ t0: payload.t0, tServer: result.serverTime });
        }).catch(() => {});
      }
    },
    connect() {
      if (!stopped) session?.wake();
    },
    disconnect() {
      stopped = true;
      socket.active = false;
      socket.connected = false;
      session?.close();
    },
  };
  queueMicrotask(() => { if (!stopped) { socket.connected = true; void notify('connect'); } });
  return socket;
}

// WebSocket-shaped adapter for the existing extension resolver.
export class PollingAgent {
  constructor(base, clientId, options = {}) {
    this.base = base;
    this.clientId = clientId;
    this.fetch = options.fetch || ((...args) => globalThis.fetch(...args));
    this.readyState = 0;
    queueMicrotask(() => { if (this.readyState === 0) { this.readyState = 1; this.onopen?.(); } });
  }
  send(raw) {
    const message = JSON.parse(raw);
    if (message.type === 'agent:hello') {
      let joined;
      const ready = new Promise(resolve => { joined = resolve; });
      this.session = new PollSession(this.base, { ...message, kind: 'agent', clientId: this.clientId }, {
        fetch: this.fetch,
        join: () => { this.readyState = 1; joined(true); },
        update: async snapshot => { for (const envelope of snapshot.envelopes) this.onmessage?.({ data: JSON.stringify({ type: 'agent:msg', envelope }) }); },
        reconnect: () => { this.readyState = 1; },
        error: error => { this.readyState = 0; this.onerror?.(error); },
        closed: error => { joined(false); this.readyState = 3; this.onclose?.({ code: error.status === 404 ? 4004 : error.status === 403 ? 4003 : 4005, reason: error.message }); },
      });
      this.session.controller.signal.addEventListener('abort', () => joined(false), { once: true });
      return ready;
    } else if (message.type === 'agent:msg') {
      return this.session?.send(message.envelope).catch(error => this.onerror?.(error));
    }
  }
  close() { this.readyState = 3; this.session?.close(); }
}
