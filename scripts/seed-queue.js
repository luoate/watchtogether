import { pollingRoom } from '@wt/shared';
import { createCipher, generateRoomKey, randomId } from '@wt/shared';
import { resolveTweet } from '../packages/agent-core/src/syndication.js';

const BASE = (process.env.BASE_URL || 'http://127.0.0.1:8787').replace(/\/$/, '');

function once(socket, event, timeoutMs = 15_000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off(event, handler);
      reject(new Error(`timeout: ${event}`));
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

async function post(path, token, payload) {
  return fetch(`${BASE}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(payload || {}),
  });
}

// The Worker never auto-creates seats: bootstrap the seed account with the
// preset administrator, then log in as it.
const admin = await (await post('/api/auth/admin-login', null, { username: 'admin', password: 'admin' })).json();
await post('/api/admin/users', admin.token, { username: 'seed' });
const account = await (await post('/api/auth/login', null, { username: 'seed' })).json();

const createdResponse = await post('/api/rooms', account.token);
if (!createdResponse.ok) throw new Error(`create room HTTP ${createdResponse.status}`);
const created = await createdResponse.json();
const key = generateRoomKey();
const clientId = randomId('seed-');
const cipher = await createCipher(key, created.roomId);
const base = await resolveTweet('2120867174654918703');
const ids = ['1', '2', '3'].map((suffix) => `${base.id.slice(0, -1)}${suffix}`);

const socket = pollingRoom(BASE);
const snapshot = once(socket, 'room:snapshot');
const joined = await emitAck(socket, 'room:join', {
  roomId: created.roomId,
  clientId,
  sessionId: randomId('s-'),
  name: 'seed',
  sessionToken: account.token,
});
await snapshot;
if (!joined.ok) throw new Error(`join failed: ${joined.error}`);

let seq = 0;
for (const id of ids) {
  seq += 1;
  const item = {
    ...base,
    id,
    text: `${base.text.slice(0, 120)} [#${seq}]`,
  };
  const envelope = await cipher.seal(clientId, seq, {
    type: 'item',
    item,
    mode: seq === 1 ? 'play' : 'append',
  });
  await socket.emit('room:msg', envelope);
}

console.log(JSON.stringify({ roomId: created.roomId, key, ids }));
socket.disconnect();
setTimeout(() => process.exit(0), 100);
