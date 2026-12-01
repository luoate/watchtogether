import assert from 'node:assert/strict';
import { createCipher, generateRoomKey, wrapRoomKey } from '@wt/shared';
import { createComputerController } from '../packages/agent-core/src/computer.js';
import { sealInviteQueue } from '../apps/web/src/room/invite-queue.js';
import { parseRoomEntry } from '../apps/web/src/utils/room-url.js';
import { createMemoryStorage } from '../packages/agent-core/src/storage.js';
import { localD1 } from './local-d1.js';
import { serveWorker } from './dev-sites.js';
import worker from '../worker/index.js';

const db = localD1();
const server = serveWorker(worker, db, 0);
await new Promise(resolve => server.once('listening', resolve));
const base = 'http://127.0.0.1:' + server.address().port;
const controller = createComputerController({ storage: createMemoryStorage(), pollMs: 2000 });
const countRooms = () => db.sqlite.prepare('SELECT COUNT(*) AS n FROM rooms').get().n;
async function api(path, token, method = 'GET', body) {
  const response = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json',
    ...(token ? { Authorization: 'Bearer ' + token } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  return { status: response.status, ...await response.json() };
}
async function waitFor(check) {
  const deadline = Date.now() + 12_000;
  do {
    const value = await check();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 80));
  } while (Date.now() < deadline);
  throw new Error('Timed out');
}
try {
  const admin = await api('/api/auth/admin-login', null, 'POST', { username: 'admin', password: 'admin' });
  const users = [];
  for (const username of ['host', 'guest', 'friend']) {
    assert.equal((await api('/api/admin/users', admin.token, 'POST', { username })).status, 201);
    users.push((await api('/api/auth/login', null, 'POST', { username })).token);
  }
  const [host, guest, friend] = users;
  await controller.startComputer({ serverUrl: base, computerToken: admin.token });
  const pc = await waitFor(async () => { const v = await api('/api/computer/key', host); return v.soloAvailable && v; });
  const secret = generateRoomKey();
  for (const event of [{ type: 'solo:settings' }, { type: 'agent:fetch', requestId: 'sample', itemId: 'bilibili:BV1xx411c7mD' }]) {
    const id = crypto.randomUUID();
    const scope = 'solo-job-' + id;
    const endpoint = '/api/solo/requests/' + id;
    const cipher = await createCipher(secret, scope);
    const body = { wrappedKey: await wrapRoomKey(pc.publicKey, secret, scope), request: await cipher.seal('viewer', 1, event) };
    assert.equal((await api(endpoint, host, 'POST', body)).status, 202);
    assert.equal((await api(endpoint, guest)).status, 404);
    assert.equal((await api(endpoint, guest, 'PUT', { failed: true })).status, 403);
    const reply = await waitFor(async () => (await api(endpoint, host)).reply);
    const { replies } = await cipher.open(reply);
    assert.equal(replies[0].type, event.type === 'solo:settings' ? 'agent:settings' : 'item');
  }
  assert.equal(countRooms(), 0);
  const invite = '/api/invitations/' + crypto.randomUUID();
  const roomId = 'ABCD23';
  const cipher = await createCipher(secret, roomId);
  const items = Array.from({length: 135}, (_, index) => ({
    id: 'bilibili:BV' + String(index).padStart(10, '0'), platform: 'bilibili', variants: [], text: 'Video ' + index,
  }));
  const watchState = { items, itemId: items[15].id, paused: true, positionMs: 8750 };
  const envelopes = await sealInviteQueue({ roomId, key: secret }, watchState);
  assert.deepEqual(await sealInviteQueue({ roomId, key: secret }, { items: [] }), []);
  const invitedPath = invite.replace('/api/invitations/', '/i/') + '#k=' + secret;
  assert.equal(parseRoomEntry(base + invitedPath).path, invitedPath);
  const payload = { roomId, envelopes, wrappedKey: await wrapRoomKey(pc.publicKey, secret, roomId) };
  assert.equal((await api(invite, host, 'PUT', payload)).state, 'pending');
  assert.equal((await api(invite, guest)).isOwner, false);
  assert.equal((await api(invite + '/accept', host, 'POST', {})).state, 'pending');
  assert.equal((await api(invite, guest, 'PUT', payload)).status, 409);
  assert.equal(countRooms(), 0);
  const accepts = await Promise.all([guest, friend].map(token => api(invite + '/accept', token, 'POST', {})));
  assert(accepts.every(value => value.state === 'active' && value.roomId === roomId));
  assert.equal(countRooms(), 1);
  assert.equal((await api(invite, host)).isOwner, true);
  const joined = await api('/api/rooms/' + roomId + '/join', null, 'POST', { clientId: 'guest-tab', sessionToken: guest });
  const history = await Promise.all(joined.envelopes.map(envelope => cipher.open(envelope)));
  assert.deepEqual(history.filter(event => event.type === 'queue:add').flatMap(event => event.items), items);
  assert.equal(history.at(-2).toItemId, watchState.itemId);
  assert.equal(history.at(-1).itemId, watchState.itemId);
  assert.equal(history.at(-1).paused, true);
  assert.equal(history.at(-1).positionMs, watchState.positionMs);
  assert.equal(history.at(-1).generation, history.at(-2).generation);
  assert.equal((await api('/api/rooms/' + roomId, host, 'DELETE')).status, 200);
  assert.equal((await api(invite + '/accept', friend, 'POST', {})).status, 410);
  assert.equal(countRooms(), 0);
  console.log('Solo resolver, deferred invitations, concurrent acceptance and encrypted handoff passed');
} finally {
  await controller.shutdown();
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  db.sqlite.close();
}
