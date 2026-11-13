import { io } from 'socket.io-client';
import { createCipher, generateRoomKey, randomId } from '@wt/shared';
import { resolveTweet } from '../apps/extension/src/syndication.js';

const BASE = process.env.BASE_URL || 'http://localhost:8080';

function once(socket, event, timeoutMs = 10_000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout: ${event}`)), timeoutMs);
    socket.once(event, (...args) => {
      clearTimeout(timer);
      resolve(args);
    });
  });
}

function emitAck(socket, event, payload, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`ack timeout: ${event}`)), timeoutMs);
    socket.emit(event, payload, (response) => {
      clearTimeout(timer);
      resolve(response);
    });
  });
}

const created = await (await fetch(`${BASE}/api/rooms`, { method: 'POST' })).json();
const key = generateRoomKey();
const cipher = await createCipher(key, created.roomId);
const base = await resolveTweet('2120867174654918703');
const ids = ['1', '2', '3'].map((suffix) => `${base.id.slice(0, -1)}${suffix}`);

const socket = io(BASE, { transports: ['websocket'], reconnection: false });
await once(socket, 'connect');
const snapshot = once(socket, 'room:snapshot');
const joined = await emitAck(socket, 'room:join', {
  roomId: created.roomId,
  clientId: randomId('c-'),
  sessionId: randomId('s-'),
  name: 'seed',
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
  const envelope = await cipher.seal('seed', seq, {
    type: 'item',
    item,
    mode: seq === 1 ? 'play' : 'append',
  });
  socket.emit('room:msg', envelope);
}

await new Promise((resolve) => setTimeout(resolve, 600));
console.log(JSON.stringify({ roomId: created.roomId, key, ids }));
socket.disconnect();
setTimeout(() => process.exit(0), 100);
