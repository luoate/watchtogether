import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import worker from '../worker/index.js';
import { localD1 } from './local-d1.js';
import { serveWorker } from './dev-sites.js';
import { pollingRoom, PollingAgent } from '../packages/shared/src/polling.js';
import { generateComputerKeyPair, generateRoomKey, normalizeAgentSettings, unwrapRoomKey, wrapRoomKey } from '@wt/shared';

const db = localD1();
const server = serveWorker(worker, db, 0);
await new Promise(resolve => server.once('listening', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const sockets = [];
async function request(path, data, token, method = data ? 'POST' : 'GET', headers = {}) {
  const response = await fetch(`${base}${path}`, { method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
    ...(data ? { body: JSON.stringify(data) } : {}),
  });
  return { status: response.status, data: await response.json() };
}
const until = async predicate => {
  const end = Date.now() + 8000;
  while (!predicate()) { if (Date.now() > end) throw new Error('timed out'); await new Promise(resolve => setTimeout(resolve, 30)); }
};
try {
  const adminLogin = await request('/api/auth/admin-login', { username: 'admin', password: 'admin' });
  assert.equal(adminLogin.status, 200);
  const computer = adminLogin.data;
  const legacyComputerToken = 'legacy-computer-token-for-authorization-check';
  db.sqlite.prepare('INSERT INTO account_tokens (token_hash, user_id, created_at) VALUES (?, ?, ?)')
    .run(createHash('sha256').update(legacyComputerToken).digest('hex'), 'u-computer', Date.now());
  assert.equal((await request('/api/auth/admin-login', { username: 'admin', password: 'wrong' })).status, 401);
  assert.equal((await request('/api/auth/login', { username: 'self-register' })).status, 404);
  assert.equal((await request('/api/auth/login', { username: 'computer' })).status, 404);
  assert.equal((await request('/api/admin/users', { username: 'unauthorized' })).status, 401);
  assert.equal((await request('/api/admin/users', { username: 'owner' }, computer.token)).status, 201);
  assert.equal((await request('/api/admin/users', { username: 'viewer' }, computer.token)).status, 201);
  assert.equal((await request('/api/admin/users', { username: 'owner' }, computer.token)).status, 409);
  const owner = (await request('/api/auth/login', { username: 'owner' })).data;
  const viewer = (await request('/api/auth/login', { username: 'viewer' })).data;
  assert.equal((await request('/api/admin/users', null, owner.token)).status, 403);
  assert.equal((await request('/api/admin/users', null, legacyComputerToken)).status, 403);
  assert.equal(computer.user.isComputer, true);
  assert.equal((await request('/api/rooms', {})).status, 401);

  // The personal library is account-wide and opaque: the Worker checks the
  // envelope shape and size, never the plaintext.
  assert.equal((await request('/api/me/library')).status, 401);
  assert.deepEqual((await request('/api/me/library', null, owner.token)).data.items, {});
  const libraryPayload = { v: 1, iv: 'A'.repeat(16), ct: 'B'.repeat(64) };
  assert.equal((await request('/api/me/library', { kind: 'chat', payload: libraryPayload }, owner.token, 'PUT')).status, 400);
  assert.equal((await request('/api/me/library',
    { kind: 'favorites', payload: { ...libraryPayload, iv: 'short' } }, owner.token, 'PUT')).status, 400);
  assert.equal((await request('/api/me/library',
    { kind: 'favorites', payload: { ...libraryPayload, zip: 'br' } }, owner.token, 'PUT')).status, 400);
  const savedLibrary = await request('/api/me/library',
    { kind: 'favorites', payload: { ...libraryPayload, zip: 'gzip' } }, owner.token, 'PUT');
  assert.equal(savedLibrary.status, 200);
  assert.ok(savedLibrary.data.updatedAt);
  const storedLibrary = await request('/api/me/library', null, owner.token);
  assert.deepEqual(storedLibrary.data.items.favorites.payload, { ...libraryPayload, zip: 'gzip' });
  assert.equal((await request('/api/me/library', null, viewer.token)).data.items.favorites, undefined);
  assert.equal((await request('/api/me/library',
    { kind: 'topics', payload: libraryPayload }, owner.token, 'PUT')).status, 200);
  assert.ok((await request('/api/me/library', null, owner.token)).data.items.topics);
  const updatedLibrary = { ...libraryPayload, ct: 'C'.repeat(64) };
  assert.equal((await request('/api/me/library',
    { kind: 'favorites', payload: updatedLibrary }, owner.token, 'PUT')).status, 200);
  assert.equal((await request('/api/me/library', null, owner.token)).data.items.favorites.payload.ct, updatedLibrary.ct);
  assert.equal((await request('/api/me/library',
    { kind: 'favorites', payload: { ...libraryPayload, ct: 'B'.repeat(700_001) } }, owner.token, 'PUT')).status, 400);
  assert.equal((await request('/api/me/library',
    { kind: 'favorites', payload: { ...libraryPayload, ct: 'B'.repeat(1_100_000) } }, owner.token, 'PUT')).status, 413);
  console.log('[ok] D1 account library: authentication, envelope validation, per-account isolation and size caps');

  const made = await request('/api/rooms', { mode: 'public', name: 'Test room' }, owner.token);
  assert.equal(made.status, 201);
  assert.equal(made.data.mode, 'public');
  const id = made.data.roomId;
  const prefix = `/api/rooms/${id}`;
  const join = (clientId, sessionToken) => request(`${prefix}/join`, { clientId, sessionId: 'test', name: clientId, sessionToken });
  const [one, two, three, full] = await Promise.all(['client-1', 'client-2', 'client-3', 'client-4']
    .map(clientId => join(clientId, viewer.token)));
  assert.equal(one.status, 200); assert.equal(two.status, 200); assert.equal(three.status, 200); assert.equal(full.status, 409);
  assert.equal((await request('/api/rooms/public')).data.rooms[0].participants, 3);
  const takeover = await join('client-1', viewer.token);
  assert.equal((await request(`${prefix}/poll`, null, one.data.token)).status, 401);
  let token = takeover.data.token;
  assert.equal((await request(`${prefix}/poll`)).status, 401);
  const envelope = { v: 1, roomId: id, senderId: 'client-1', clientSeq: 1, nonce: 'abcdefgh', ciphertext: 'abcdefghijklmnop' };
  assert.equal((await request(`${prefix}/messages`, { ...envelope, senderId: 'client-2' }, token)).status, 400);
  assert.equal((await request(`${prefix}/messages`, { ...envelope, roomId: 'AAAAAA' }, token)).status, 400);
  assert.equal((await request(`${prefix}/messages`, envelope, token)).status, 200);
  assert.equal((await request(`${prefix}/messages`, envelope, token)).status, 200);
  const messages = (await request(`${prefix}/poll`, null, two.data.token)).data.envelopes;
  assert.equal(messages.length, 1);
  assert.equal((await request(`${prefix}/poll?after=${messages[0].seq}`, null, token)).data.envelopes.length, 0);
  // Exercise the actual signal HTTP route and SQL, not a transport mock.
  assert.equal(takeover.data.signalSupported, true);
  const signal = { ...envelope, channel: 'signal', slot: 'status', sessionId: 'test', clientSeq: 7 };
  const historyBefore = db.sqlite.prepare('SELECT * FROM envelopes').all();
  const activeBefore = db.sqlite.prepare('SELECT last_active FROM rooms WHERE id = ?').get(id).last_active;
  const seenBefore = db.sqlite.prepare('SELECT last_seen FROM sessions WHERE client_id = ?').get('client-1').last_seen;
  assert.equal((await request(`${prefix}/signals`, signal)).status, 401);
  assert.equal((await request(`${prefix}/signals`, { ...signal, senderId: 'client-2' }, token)).status, 400);
  assert.equal((await request(`${prefix}/signals`, { ...signal, sessionId: 'spoof' }, token)).status, 400);
  assert.equal((await request(`${prefix}/signals`, { ...signal, slot: 'other' }, token)).status, 400);
  assert.equal((await request(`${prefix}/messages`, signal, token)).status, 400);
  assert.equal((await request(`${prefix}/signals`, { ...signal, ciphertext: 'A'.repeat(16_385) }, token)).status, 400);
  assert.equal((await request(`${prefix}/signals`, signal, token)).status, 200);
  const firstSignal = (await request(`${prefix}/poll`, null, two.data.token)).data.signals[0];
  assert.equal(firstSignal.sessionId, 'test');
  assert.equal(firstSignal.expiresAt - firstSignal.serverTime, 10_000);
  assert.equal(firstSignal.seq, undefined);
  assert.equal((await request(`${prefix}/signals`, signal, token)).status, 200);
  assert.equal((await request(`${prefix}/signals`, { ...signal, clientSeq: 8 }, token)).status, 429);
  assert.equal((await request(`${prefix}/signals`, { ...signal, slot: 'request' }, token)).status, 200);
  assert.equal((await request(`${prefix}/signals`, { ...signal, slot: 'response', ciphertext: 'A'.repeat(20_000) }, token)).status, 200);
  const saved = db.sqlite.prepare("SELECT * FROM room_signals WHERE slot = 'status'").get();
  assert.equal(saved.expires_at, firstSignal.expiresAt);
  db.sqlite.prepare("UPDATE room_signals SET expires_at = ?, server_time = ? WHERE slot = 'status'").run(Date.now() - 1, Date.now() - 10_001);
  assert.equal((await request(`${prefix}/signals`, signal, token)).status, 200);
  assert.equal((await request(`${prefix}/poll`, null, two.data.token)).data.signals.some(s => s.slot === 'status'), false);
  assert.equal(db.sqlite.prepare('SELECT last_active FROM rooms WHERE id = ?').get(id).last_active, activeBefore);
  assert.equal(db.sqlite.prepare('SELECT last_seen FROM sessions WHERE client_id = ?').get('client-1').last_seen, seenBefore);
  assert.deepEqual(db.sqlite.prepare('SELECT * FROM envelopes').all(), historyBefore);
  const replacement = await join('client-1', viewer.token);
  assert.equal((await request(`${prefix}/signals`, { ...signal, clientSeq: 100 }, token)).status, 401);
  assert.equal((await request(`${prefix}/poll`, null, two.data.token)).data.signals.length, 0);
  assert.equal((await request(`${prefix}/signals`, signal, replacement.data.token)).status, 200);
  await request(`${prefix}/leave`, {}, replacement.data.token);
  assert.equal(db.sqlite.prepare('SELECT COUNT(*) AS n FROM room_signals').get().n, 0);
  console.log('[ok] Signal route: session identity, spoof rejection, slot limits, rate/sequence/TTL, takeover/leave, unchanged history and idle lease');
  // Restore the original test's active page credential.
  const restored = await join('client-1', viewer.token);
  token = restored.data.token;
  assert.equal((await request(`${prefix}/join`, { kind: 'agent', clientId: 'agent-1', roomToken: 'bad' })).status, 403);
  // A viewer's page session cannot pair the resolver.
  assert.equal((await request(`${prefix}/agent-token`, {}, token)).status, 403);
  // The computer account joins as a resolver and does not take a viewer seat.
  const computerPage = await join('computer-page', computer.token);
  assert.equal(computerPage.status, 200);
  assert.equal((await request('/api/rooms/public')).data.rooms[0].participants, 3);
  const grant = (await request(`${prefix}/agent-token`, {}, computerPage.data.token)).data.token;
  const agent = await request(`${prefix}/join`, { kind: 'agent', clientId: 'agent-1', roomToken: grant });
  assert.equal(agent.status, 200);
  assert.equal((await request(`${prefix}/signals`, { ...signal, senderId: 'agent-1' }, agent.data.token)).status, 403);
  assert.equal((await request(`${prefix}/messages`, { ...signal, senderId: 'agent-1' }, agent.data.token)).status, 400);
  assert.equal((await request(`${prefix}/poll`, null, token)).data.agentConnected, true);
  db.sqlite.prepare('UPDATE sessions SET last_seen = ? WHERE kind = ?').run(Date.now() - 100_000, 'agent');
  assert.equal((await request(`${prefix}/poll`, null, token)).data.agentConnected, false);
  assert.equal((await request(prefix, { name: 'Renamed' }, null, 'PATCH', { 'X-Owner-Token': 'wrong' })).status, 403);
  assert.equal((await request(prefix, { name: 'Renamed' }, null, 'PATCH', { 'X-Owner-Token': made.data.ownerToken })).data.name, 'Renamed');
  assert.equal((await request(prefix, { name: 'Renamed again' }, owner.token, 'PATCH')).data.name, 'Renamed again');
  assert.equal((await request(prefix, null, viewer.token, 'DELETE')).status, 403);
  assert.equal((await request(prefix, null, null, 'DELETE', { 'X-Owner-Token': made.data.ownerToken })).status, 200);
  assert.equal((await request(`${prefix}/poll`, null, token)).status, 404);
  assert.equal(db.sqlite.prepare('SELECT COUNT(*) AS count FROM envelopes').get().count, 0);
  console.log('[ok] D1 SQL: accounts, capacity, takeover, authentication, replay deduplication, cursors, agent leases, owner actions and cascade deletion');

  // The computer resolver publishes one key on D1. Owners wrap room keys to
  // it; the resolver lists and unwraps them without opening a room page.
  const pair = await generateComputerKeyPair();
  const registered = await request('/api/computer/key', { publicKey: pair.publicKey }, computer.token);
  assert.equal(registered.status, 200);
  assert.ok(registered.data.keyId);
  const publicKeyInfo = await request('/api/computer/key');
  assert.equal(publicKeyInfo.data.keyId, registered.data.keyId);
  assert.equal(publicKeyInfo.data.online, true);
  assert.equal((await request('/api/computer/key', { publicKey: pair.publicKey }, owner.token)).status, 403);
  assert.equal((await request('/api/computer/rooms', null, owner.token)).status, 403);

  // Settings live on the computer account in D1, so a second paired endpoint
  // reads exactly what the first one saved.
  const defaultSettings = normalizeAgentSettings({});
  assert.equal((await request('/api/computer/settings', null, owner.token)).status, 403);
  assert.equal((await request('/api/computer/settings', defaultSettings, owner.token, 'PUT')).status, 403);
  const initialSettings = await request('/api/computer/settings', null, computer.token);
  assert.equal(initialSettings.status, 200);
  assert.deepEqual(initialSettings.data.settings, defaultSettings);
  const savedSettings = await request('/api/computer/settings', {
    exploreTopics: ' Cats, space\ncats，music ',
    relatedEnabled: false,
    exploreEnabled: true,
    autoOpenXTab: false,
  }, computer.token, 'PUT');
  assert.equal(savedSettings.status, 200);
  assert.deepEqual(savedSettings.data.settings, normalizeAgentSettings({
    exploreTopics: ['Cats', 'space', 'music'],
    relatedEnabled: false,
    exploreEnabled: true,
    autoOpenXTab: false,
  }));
  assert.deepEqual((await request('/api/computer/settings', null, computer.token)).data.settings,
    savedSettings.data.settings);
  assert.deepEqual((await request('/api/computer/settings', null, legacyComputerToken)).data.settings,
    savedSettings.data.settings);
  assert.deepEqual(JSON.parse(db.sqlite.prepare(
    'SELECT computer_settings AS settings FROM users WHERE id = ?').get('u-computer').settings),
  savedSettings.data.settings);
  assert.equal((await request('/api/computer/settings',
    { exploreTopics: 'x'.repeat(256 * 1024 + 1) }, computer.token, 'PUT')).status, 413);
  console.log('[ok] D1 computer settings: computer-only access, normalization, bounded body and account-wide persistence');

  const keyA = generateRoomKey();
  const roomA = await request('/api/rooms', {}, owner.token);
  const wrappedA = await wrapRoomKey(pair.publicKey, keyA, roomA.data.roomId);
  const deliverA = await request(`/api/rooms/${roomA.data.roomId}/computer-key`, { wrappedKey: wrappedA },
    null, 'PUT', { 'X-Owner-Token': roomA.data.ownerToken });
  assert.equal(deliverA.status, 200);
  const stalePair = await generateComputerKeyPair();
  const staleDeliver = await request(`/api/rooms/${roomA.data.roomId}/computer-key`,
    { wrappedKey: await wrapRoomKey(stalePair.publicKey, keyA, roomA.data.roomId) },
    null, 'PUT', { 'X-Owner-Token': roomA.data.ownerToken });
  assert.equal(staleDeliver.status, 409);
  assert.equal((await request(`/api/rooms/${roomA.data.roomId}`)).data.computerKeyId, registered.data.keyId);

  const served = await request('/api/computer/rooms', null, computer.token);
  assert.equal(served.status, 200);
  assert.deepEqual(served.data.settings, savedSettings.data.settings);
  const servedA = served.data.rooms.find(room => room.roomId === roomA.data.roomId);
  assert.ok(servedA);
  assert.equal(await unwrapRoomKey(pair.privateKey, roomA.data.roomId, servedA.wrappedKey), keyA);

  const keyB = generateRoomKey();
  const roomB = await request('/api/rooms', { mode: 'solo' }, owner.token);
  assert.equal((await request(`/api/rooms/${roomB.data.roomId}/computer-key`,
    { wrappedKey: await wrapRoomKey(pair.publicKey, keyB, roomB.data.roomId) },
    null, 'PUT', { 'X-Owner-Token': roomB.data.ownerToken })).status, 200);
  const servedBoth = await request('/api/computer/rooms', null, computer.token);
  assert.ok(servedBoth.data.rooms.some(room => room.roomId === roomA.data.roomId));
  assert.ok(servedBoth.data.rooms.some(room => room.roomId === roomB.data.roomId));
  assert.equal(await unwrapRoomKey(pair.privateKey, roomB.data.roomId,
    servedBoth.data.rooms.find(room => room.roomId === roomB.data.roomId).wrappedKey), keyB);
  assert.equal((await request(`/api/computer/rooms/${roomB.data.roomId}`, null, owner.token, 'DELETE')).status, 403);
  assert.equal((await request(`/api/computer/rooms/${roomB.data.roomId}`, null, legacyComputerToken, 'DELETE')).status, 403);
  assert.equal((await request(`/api/computer/rooms/${roomB.data.roomId}`, null, computer.token, 'DELETE')).status, 200);

  const joinA = await request(`/api/rooms/${roomA.data.roomId}/computer-join`, {}, computer.token);
  assert.equal(joinA.status, 200);
  assert.ok(joinA.data.token);
  const computerChannel = new PollingAgent(base, 'computer-agent-a');
  sockets.push(computerChannel);
  computerChannel.onopen = () => computerChannel.send(JSON.stringify({
    type: 'agent:hello', roomId: roomA.data.roomId, roomToken: joinA.data.token,
  }));
  await until(() => computerChannel.session?.token);
  assert.equal((await request(`/api/rooms/${roomA.data.roomId}`)).data.agentConnected, true);
  console.log('[ok] D1 computer key, wrapped room keys, room list and automatic agent join');

  // A solo room is one owner plus the resolver. Other viewer accounts are
  // refused even when they know the room id.
  const solo = await request('/api/rooms', {}, owner.token);
  assert.equal(solo.status, 201);
  assert.equal(solo.data.mode, 'solo');
  const soloPrefix = `/api/rooms/${solo.data.roomId}`;
  const soloJoin = (clientId, sessionToken) => request(`${soloPrefix}/join`, { clientId, sessionToken });
  assert.equal((await soloJoin('solo-owner', owner.token)).status, 200);
  assert.equal((await soloJoin('solo-other', viewer.token)).status, 403);
  assert.equal((await soloJoin('solo-computer', computer.token)).status, 200);
  assert.equal((await request(soloPrefix)).data.mode, 'solo');
  assert.equal((await request(soloPrefix)).data.participants.length, 2);
  assert.equal((await request('/api/rooms/public')).data.rooms.some(room => room.roomId === solo.data.roomId), false);
  assert.equal((await request(soloPrefix, { mode: 'shared' }, viewer.token, 'PATCH')).status, 403);
  assert.equal((await request(soloPrefix, { mode: 'shared' }, owner.token, 'PATCH')).status, 200);
  assert.equal((await request(soloPrefix, { mode: 'shared' }, owner.token, 'PATCH')).status, 200);
  assert.equal((await soloJoin('solo-other', viewer.token)).status, 200);
  assert.equal((await request(soloPrefix)).data.mode, 'shared');
  assert.equal((await request('/api/rooms/public')).data.rooms.some(room => room.roomId === solo.data.roomId), false);
  console.log('[ok] solo by default, owner-only invitation upgrade, same unlisted room');

  const second = (await request('/api/rooms', {}, owner.token)).data;
  let received = null;
  let closed = false;
  const room = pollingRoom(base); sockets.push(room);
  room.on('connect', () => room.emit('room:join', { roomId: second.roomId, clientId: 'page-1', name: 'Page', sessionToken: computer.token }));
  room.on('room:snapshot', () => {});
  room.on('room:msg', e => { received = e; });
  room.on('room:closed', payload => { assert.equal(payload.roomId, second.roomId); closed = true; });
  await until(() => db.sqlite.prepare("SELECT COUNT(*) AS n FROM sessions WHERE room_id = ? AND kind = 'web'").get(second.roomId).n === 1);
  const agentToken = await new Promise(resolve => room.emit('agent:token:request', resolve));
  assert.equal(agentToken.ok, true);
  const channel = new PollingAgent(base, 'agent-test'); sockets.push(channel);
  channel.onopen = () => channel.send(JSON.stringify({ type: 'agent:hello', roomId: second.roomId, roomToken: agentToken.token }));
  await until(() => channel.session?.token);
  await channel.send(JSON.stringify({ type: 'agent:msg', envelope: { ...envelope, roomId: second.roomId, senderId: 'agent-test' } }));
  await until(() => received);
  assert.equal(received.senderId, 'agent-test');
  db.sqlite.prepare("DELETE FROM sessions WHERE room_id = ? AND kind = 'web'").run(second.roomId);
  await channel.send(JSON.stringify({ type: 'agent:msg', envelope: { ...envelope, roomId: second.roomId, senderId: 'agent-test', clientSeq: 2 } }));
  await until(() => received.clientSeq === 2);
  await request(`/api/rooms/${second.roomId}`, null, null, 'DELETE', { 'X-Owner-Token': second.ownerToken });
  await until(() => closed);
  console.log('[ok] Real HTTP transport: page join, agent pairing, encrypted envelope delivery, session recovery and room closure');
} finally {
  for (const socket of sockets) socket.disconnect ? socket.disconnect() : socket.close();
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  db.sqlite.close();
}
