import assert from 'node:assert/strict';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { io } from 'socket.io-client';

async function freePort() {
  const server = net.createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}
const port = await freePort();
const agentPort = await freePort();
const child = spawn(process.execPath, ['apps/server/src/index.js'], {
  env: { ...process.env, PORT: String(port), AGENT_PORT: String(agentPort) }, stdio: ['ignore', 'pipe', 'pipe'],
});
const base = `http://127.0.0.1:${port}`;
const sockets = [];
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
async function request(path, data, token) {
  const response = await fetch(base + path, { method: data ? 'POST' : 'GET',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    ...(data ? { body: JSON.stringify(data) } : {}),
  });
  assert.ok(response.ok);
  return response.json();
}
async function connect(clientId, sessionId, token, roomId) {
  const socket = io(base, { reconnection: false, transports: ['websocket'] });
  sockets.push(socket);
  await once(socket, 'connect');
  const snapshot = once(socket, 'room:snapshot');
  assert.deepEqual(await socket.timeout(2000).emitWithAck('room:join', { roomId, clientId, sessionId, sessionToken: token }), { ok: true });
  return { socket, snapshot: (await snapshot)[0] };
}
try {
  let ready = false;
  for (let n = 0; n < 100; n++) {
    if (child.exitCode !== null) throw new Error(`server exited: ${child.exitCode}`);
    try { await request('/api/health'); ready = true; break; } catch { await wait(50); }
  }
  assert.ok(ready, 'server ready');
  const account = await request('/api/auth/login', { username: 'signal-test' });
  const room = await request('/api/rooms', {}, account.token);
  const { socket: a, snapshot } = await connect('signal-a', 'page-a', account.token, room.roomId);
  const { socket: b } = await connect('signal-b', 'page-b', account.token, room.roomId);
  assert.equal(snapshot.signalSupported, true);
  assert.deepEqual(snapshot.signals, []);
  const signal = { v: 1, roomId: room.roomId, senderId: 'signal-a', sessionId: 'page-a',
    clientSeq: 1, channel: 'signal', slot: 'status', nonce: 'abcdefgh', ciphertext: 'abcdefghijklmnop' };
  const send = payload => a.timeout(2000).emitWithAck('room:signal', payload);
  assert.equal((await send({ ...signal, senderId: 'signal-b' })).error, 'bad_signal');
  assert.equal((await send({ ...signal, sessionId: 'page-b' })).error, 'bad_signal');
  assert.equal((await send({ ...signal, slot: 'invalid' })).error, 'bad_signal');
  assert.equal((await send({ ...signal, ciphertext: 'A'.repeat(16_385) })).error, 'bad_signal');
  const event = once(b, 'room:signal');
  assert.deepEqual(await send(signal), { ok: true });
  const stamped = (await event)[0];
  assert.equal(stamped.expiresAt - stamped.serverTime, 10_000);
  assert.equal(stamped.sessionId, 'page-a');
  assert.equal(stamped.seq, undefined);
  assert.deepEqual(await send(signal), { ok: true });
  assert.equal((await send({ ...signal, clientSeq: 2 })).error, 'signal_rate_limited');
  assert.deepEqual(await send({ ...signal, slot: 'request' }), { ok: true });
  assert.deepEqual(await send({ ...signal, slot: 'response', ciphertext: 'A'.repeat(20_000) }), { ok: true });
  a.emit('room:msg', signal);
  await wait(50);
  const { socket: c, snapshot: live } = await connect('signal-c', 'page-c', account.token, room.roomId);
  assert.equal(live.signals.length, 3);
  assert.equal(live.envelopes.length, 0);
  c.disconnect();
  await wait(10_050);
  assert.deepEqual(await send(signal), { ok: true });
  const { socket: d, snapshot: expired } = await connect('signal-c', 'page-c2', account.token, room.roomId);
  assert.equal(expired.signals.length, 0, 'stale sequence must not revive expired signal');
  d.disconnect();
  await wait(50);
  await send({ ...signal, clientSeq: 2 });
  const replacement = await connect('signal-a', 'page-a2', account.token, room.roomId);
  assert.equal(replacement.snapshot.signals.length, 0, 'takeover removes previous session signals');
  assert.equal(a.connected, false);
  console.log('[ok] Node Socket.IO signals: identity, fanout, slot caps/rates, TTL/replay, history isolation and takeover');
} finally {
  for (const socket of sockets) socket.disconnect();
  child.kill('SIGTERM');
  if (child.exitCode === null) await once(child, 'exit');
}
