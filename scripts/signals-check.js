import assert from 'node:assert/strict';
import worker from '../worker/index.js';
import { localD1 } from './local-d1.js';
import { serveWorker } from './dev-sites.js';
import { pollingRoom } from '../packages/shared/src/polling.js';

// Runs the Worker source in-process against an in-memory D1 shim, then drives
// the real HTTPS polling transport. Nothing is spawned and no port is fixed.
const db = localD1(':memory:');
const server = serveWorker(worker, db, 0);
await new Promise(resolve => server.once('listening', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const sockets = [];
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

async function request(path, data, token) {
  const response = await fetch(base + path, {
    method: data ? 'POST' : 'GET',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    ...(data ? { body: JSON.stringify(data) } : {}),
  });
  assert.ok(response.ok, `${path} returned ${response.status}`);
  return response.json();
}

function once(socket, event, timeoutMs = 15_000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off(event, handler);
      reject(new Error(`timeout waiting for ${event}`));
    }, timeoutMs);
    function handler(...args) {
      clearTimeout(timer);
      socket.off(event, handler);
      resolve(args);
    }
    socket.on(event, handler);
  });
}

function emitAck(socket, event, payload, timeoutMs = 15_000) {
  return new Promise((resolve, reject) => {
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      reject(new Error(`ack timeout: ${event}`));
    }, timeoutMs);
    socket.emit(event, payload, (response) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(response);
    });
  });
}

async function connect(clientId, sessionId, token, roomId) {
  const socket = pollingRoom(base);
  sockets.push(socket);
  const snapshot = once(socket, 'room:snapshot');
  const ack = await emitAck(socket, 'room:join', { roomId, clientId, sessionId, sessionToken: token });
  assert.deepEqual(ack, { ok: true });
  return { socket, snapshot: (await snapshot)[0] };
}

// pollingRoom rejects a failed signal send; the assertions below want the
// Socket.IO-shaped ack payload instead.
const send = (socket, payload) => socket.emit('room:signal', payload)
  .then(result => result, error => ({ ok: false, error: error.message }));

try {
  const admin = await request('/api/auth/admin-login', { username: 'admin', password: 'admin' });
  await request('/api/admin/users', { username: 'signal-test' }, admin.token);
  const account = await request('/api/auth/login', { username: 'signal-test' });
  const room = await request('/api/rooms', {}, account.token);
  const { socket: a, snapshot } = await connect('signal-a', 'page-a', account.token, room.roomId);
  const { socket: b } = await connect('signal-b', 'page-b', account.token, room.roomId);
  assert.equal(snapshot.signalSupported, true);
  assert.deepEqual(snapshot.signals, []);
  const signal = { v: 1, roomId: room.roomId, senderId: 'signal-a', sessionId: 'page-a',
    clientSeq: 1, channel: 'signal', slot: 'status', nonce: 'abcdefgh', ciphertext: 'abcdefghijklmnop' };
  const fromA = payload => send(a, payload);
  // The Worker validates the envelope before the signal slot rules, so a
  // spoofed sender surfaces as bad_envelope rather than bad_signal.
  assert.equal((await fromA({ ...signal, senderId: 'signal-b' })).error, 'bad_envelope');
  assert.equal((await fromA({ ...signal, sessionId: 'page-b' })).error, 'bad_signal');
  assert.equal((await fromA({ ...signal, slot: 'invalid' })).error, 'bad_signal');
  assert.equal((await fromA({ ...signal, ciphertext: 'A'.repeat(16_385) })).error, 'bad_signal');
  const event = once(b, 'room:signal');
  assert.deepEqual(await fromA(signal), { ok: true });
  // Sent back-to-back, inside the 250 ms per-slot budget.
  assert.equal((await fromA({ ...signal, clientSeq: 2 })).error, 'signal_rate_limited');
  const stamped = (await event)[0];
  // expiresAt is stamped at send time; serverTime comes from the poll that
  // delivered it, so the remaining TTL is at most 10 s.
  assert.ok(stamped.expiresAt - stamped.serverTime > 8_000 && stamped.expiresAt - stamped.serverTime <= 10_000,
    `unexpected signal TTL: ${stamped.expiresAt - stamped.serverTime}`);
  assert.equal(stamped.sessionId, 'page-a');
  assert.equal(stamped.seq, undefined);
  assert.deepEqual(await fromA(signal), { ok: true });
  assert.deepEqual(await fromA({ ...signal, slot: 'request' }), { ok: true });
  assert.deepEqual(await fromA({ ...signal, slot: 'response', ciphertext: 'A'.repeat(20_000) }), { ok: true });
  // A signal-shaped payload is not history: it must be rejected by the message route.
  await a.emit('room:msg', signal).catch(() => {});
  const { snapshot: live } = await connect('signal-c', 'page-c', account.token, room.roomId);
  assert.equal(live.signals.length, 3);
  assert.equal(live.envelopes.length, 0);
  await wait(10_050);
  assert.deepEqual(await fromA(signal), { ok: true });
  const { snapshot: expired } = await connect('signal-c', 'page-c2', account.token, room.roomId);
  assert.equal(expired.signals.length, 0, 'stale sequence must not revive expired signal');
  await wait(300);
  await fromA({ ...signal, clientSeq: 2 });
  const replacement = await connect('signal-a', 'page-a2', account.token, room.roomId);
  assert.equal(replacement.snapshot.signals.length, 0, 'takeover removes previous session signals');
  console.log('[ok] Worker polling signals: identity, fanout, slot caps/rates, TTL/replay, history isolation and takeover');
} finally {
  for (const socket of sockets) socket.disconnect();
  await new Promise(resolve => server.close(resolve));
  db.sqlite.close();
}
