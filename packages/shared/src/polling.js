// Dependency-free HTTPS transport shared by the page and MV3 extension.
export class PollSession {
  constructor(base, input, handlers = {}) {
    this.base = base.replace(/\/$/, '');
    this.input = input;
    this.handlers = handlers;
    this.active = true;
    this.connected = false;
    this.cursor = 0;
    this.token = '';
    this.queue = Promise.resolve();
    this.controller = new AbortController();
    this.recoveryPending = false;
    this.loop();
  }
  async request(action, data, method = 'POST') {
    const timeout = AbortSignal.timeout(15_000);
    const signal = AbortSignal.any ? AbortSignal.any([timeout, this.controller.signal]) : timeout;
    const response = await fetch(`${this.base}/api/rooms/${this.input.roomId}/${action}`, {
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
        delay = 1000;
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
        delay = Math.min(delay * 2, 10_000);
      }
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
  send(envelope) {
    const task = this.queue.then(async () => {
      for (let attempt = 0; attempt < 3; attempt++) {
        if (!this.active) throw new Error('disconnected');
        try { return await this.request('messages', envelope); }
        catch (error) {
          if (error.status && error.status < 500 || attempt === 2) throw error;
          await new Promise(resolve => setTimeout(resolve, 500 * (attempt + 1)));
        }
      }
    });
    this.queue = task.catch(() => {});
    return task;
  }
  wake() {
    if (!this.active) return;
    clearTimeout(this.timer);
    this.timer = null;
    const wake = this.wakeResolver;
    this.wakeResolver = null;
    wake?.();
  }
  close() {
    if (!this.active) return;
    this.active = false;
    this.connected = false;
    this.controller.abort();
    this.wake();
    if (this.token) fetch(`${this.base}/api/rooms/${this.input.roomId}/leave`, {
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
  const notify = async (name, value) => {
    for (const handler of [...(listeners.get(name) || [])]) await handler(value);
  };
  const metadata = async snapshot => {
    const next = JSON.stringify(snapshot.participants);
    if (next !== presence) { presence = next; await notify('presence:update', snapshot.participants); }
    if (agent !== snapshot.agentConnected) { agent = snapshot.agentConnected; await notify('agent:status', { connected: agent }); }
  };
  const socket = {
    active: true,
    connected: false,
    on(name, handler) { if (!listeners.has(name)) listeners.set(name, []); listeners.get(name).push(handler); return socket; },
    off(name, handler) { listeners.set(name, (listeners.get(name) || []).filter(fn => fn !== handler)); return socket; },
    emit(name, payload, ack) {
      if (stopped) return;
      if (name === 'room:join') {
        session?.close();
        const current = new PollSession(base, { ...payload, kind: 'web' }, {
          join: async snapshot => {
            if (session !== current) return;
            socket.connected = true;
            ack?.({ ok: true });
            await notify('room:snapshot', snapshot);
            await metadata(snapshot);
          },
          update: async snapshot => {
            if (session !== current) return;
            await metadata(snapshot);
            for (const e of snapshot.envelopes) await notify('room:msg', e);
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
      } else if (name === 'room:msg') {
        return session?.send(payload).catch(error => notify('connect_error', error));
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
  constructor(base, clientId) {
    this.base = base;
    this.clientId = clientId;
    this.readyState = 0;
    queueMicrotask(() => { if (this.readyState === 0) { this.readyState = 1; this.onopen?.(); } });
  }
  send(raw) {
    const message = JSON.parse(raw);
    if (message.type === 'agent:hello') {
      this.session = new PollSession(this.base, { ...message, kind: 'agent', clientId: this.clientId }, {
        join: () => { this.readyState = 1; },
        update: async snapshot => { for (const envelope of snapshot.envelopes) this.onmessage?.({ data: JSON.stringify({ type: 'agent:msg', envelope }) }); },
        reconnect: () => { this.readyState = 1; },
        error: error => { this.readyState = 0; this.onerror?.(error); },
        closed: error => { this.readyState = 3; this.onclose?.({ code: error.status === 404 ? 4004 : error.status === 403 ? 4003 : 4005, reason: error.message }); },
      });
    } else if (message.type === 'agent:msg') {
      return this.session?.send(message.envelope).catch(error => this.onerror?.(error));
    }
  }
  close() { this.readyState = 3; this.session?.close(); }
}
