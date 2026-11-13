import { io } from 'socket.io-client';
import { WebSocket as NodeWebSocket } from 'ws';
import { createCipher, generateRoomKey, randomId, wrapRoomKey } from '@wt/shared';

const BASE = process.env.BASE_URL || 'http://localhost:8080';
const AGENT_URL = process.env.AGENT_URL
  || BASE.replace(/^http/, 'ws').replace(/\/$/, '').replace(/:8080$/, ':8081') + '/agent';

// Minimal chrome.storage mock so the real extension modules can run under
// Node. This tests the code path; it is not a Chrome environment.
const local = new Map();
const session = new Map();
function storageArea(map) {
  return {
    async get(keys) {
      const list = typeof keys === 'string'
        ? [keys]
        : (Array.isArray(keys) ? keys : Object.keys(keys || {}));
      const out = {};
      for (const key of list) {
        if (map.has(key)) out[key] = map.get(key);
      }
      return out;
    },
    async set(values) {
      for (const [key, value] of Object.entries(values)) map.set(key, value);
    },
    async remove(key) {
      map.delete(key);
    },
  };
}
globalThis.chrome = {
  storage: { local: storageArea(local), session: storageArea(session) },
};
globalThis.WebSocket = NodeWebSocket;

const { startComputer, computerState, stopComputer } = await import('../apps/extension/src/computer.js');

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function waitFor(check, message, timeoutMs = 30_000, stepMs = 250) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
  throw new Error(message);
}

function once(socket, event, predicate = () => true, timeoutMs = 20_000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off(event, handler);
      reject(new Error(`timeout waiting for ${event}`));
    }, timeoutMs);
    function handler(...args) {
      let matches = false;
      try {
        matches = predicate(...args);
      } catch {
        matches = false;
      }
      if (!matches) return;
      clearTimeout(timer);
      socket.off(event, handler);
      resolve(args);
    }
    socket.on(event, handler);
  });
}

function emitAck(socket, event, payload, timeoutMs = 5000) {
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

async function main() {
  const loginResponse = await fetch(`${BASE}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'computer' }),
  });
  assert(loginResponse.ok, `computer login HTTP ${loginResponse.status}`);
  const computer = await loginResponse.json();
  assert(computer.user.isComputer, 'computer account flag missing');

  const created = await (await fetch(`${BASE}/api/rooms`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${computer.token}` },
  })).json();
  const roomKey = generateRoomKey();
  const clientId = randomId('c-');
  const cipher = await createCipher(roomKey, created.roomId);

  const socket = io(BASE, { transports: ['websocket'], reconnection: false });
  await once(socket, 'connect');
  const snapshot = once(socket, 'room:snapshot');
  const joinResult = await emitAck(socket, 'room:join', {
    roomId: created.roomId,
    clientId,
    sessionId: randomId('s-'),
    name: computer.user.displayName,
    sessionToken: computer.token,
  });
  await snapshot;
  assert(joinResult.ok, 'join failed');

  // Pair the extension once with the computer account. It registers its own
  // long-lived key, and the room owner only has to hand over a wrapped key.
  const keyId = await startComputer({
    serverUrl: BASE,
    agentUrl: AGENT_URL,
    computerToken: computer.token,
  });
  assert(keyId, 'computer controller did not publish a key id');
  await waitFor(async () => {
    const info = await (await fetch(`${BASE}/api/computer/key`)).json();
    return info.keyId === keyId && info.online;
  }, 'computer key was not registered');

  const info = await (await fetch(`${BASE}/api/computer/key`)).json();
  const wrapped = await wrapRoomKey(info.publicKey, roomKey, created.roomId);
  const delivered = await fetch(`${BASE}/api/rooms/${created.roomId}/computer-key`, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      'X-Owner-Token': created.ownerToken,
    },
    body: JSON.stringify({ wrappedKey: wrapped }),
  });
  assert(delivered.ok, `deliver room key HTTP ${delivered.status}`);

  const online = once(socket, 'agent:status', (status) => status?.connected === true, 30_000);
  await online;
  await waitFor(async () => {
    const state = await computerState();
    return state.online
      && state.rooms.some((room) => room.roomId === created.roomId && room.connected);
  }, 'computer controller did not join the room');
  console.log('[ok] computer controller paired once, unwrapped the key, and joined');

  const itemPromise = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('no item/agent:error from extension')), 25_000);
    function handler(envelope) {
      cipher.open(envelope).then((event) => {
        if (event.type !== 'item' && event.type !== 'agent:error') return;
        clearTimeout(timer);
        socket.off('room:msg', handler);
        resolve(event);
      }).catch(() => {});
    }
    socket.on('room:msg', handler);
  });

  const request = await cipher.seal(clientId, 1, {
    type: 'agent:fetch',
    requestId: randomId('r-'),
    tweetId: '2120867174654918703',
  });
  socket.emit('room:msg', request);

  const event = await itemPromise;
  assert(event.type === 'item', `agent returned ${event.type}: ${event.message || ''}`);
  assert(event.item.variants.length >= 1, 'no variants returned');
  assert(
    event.item.variants.every((variant) => variant.url.startsWith('https://video.twimg.com/')),
    'unexpected variant host',
  );
  console.log(`[ok] extension resolved ${event.item.variants.length} variants for @${event.item.handle}`);
  console.log(`[ok] best ${Math.round(event.item.variants[0].bitrate / 1000)} kbps`);

  socket.disconnect();
  stopComputer();
  setTimeout(() => process.exit(0), 100);
}

main().catch((error) => {
  console.error(`[extension-check] FAILED: ${error.message}`);
  process.exit(1);
});
