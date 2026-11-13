import { io } from 'socket.io-client';
import { WebSocket as NodeWebSocket } from 'ws';
import { createCipher, generateRoomKey, randomId } from '@wt/shared';

const BASE = process.env.BASE_URL || 'http://localhost:8080';
const AGENT_URL = process.env.AGENT_URL
  || BASE.replace(/^http/, 'ws').replace(/\/$/, '').replace(/:8080$/, ':8081') + '/agent';

// Minimal chrome.storage.session mock so the real extension agent module can
// run under Node. This tests the code path; it is not a Chrome environment.
const store = new Map();
globalThis.chrome = {
  storage: {
    session: {
      async get(keys) {
        const list = typeof keys === 'string'
          ? [keys]
          : (Array.isArray(keys) ? keys : Object.keys(keys || {}));
        const out = {};
        for (const key of list) {
          if (store.has(key)) out[key] = store.get(key);
        }
        return out;
      },
      async set(values) {
        for (const [key, value] of Object.entries(values)) store.set(key, value);
      },
    },
  },
};
globalThis.WebSocket = NodeWebSocket;

const { startAgent } = await import('../apps/extension/src/agent.js');

function assert(condition, message) {
  if (!condition) throw new Error(message);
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

  const token = await emitAck(socket, 'agent:token:request', {});
  assert(token.ok && token.token, 'agent token failed');

  const online = once(socket, 'agent:status', (status) => status?.connected === true);
  await startAgent({
    serverUrl: BASE,
    agentUrl: AGENT_URL,
    roomId: created.roomId,
    roomToken: token.token,
    roomKey,
  });
  await online;
  console.log('[ok] extension agent module connected');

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
  setTimeout(() => process.exit(0), 100);
}

main().catch((error) => {
  console.error(`[extension-check] FAILED: ${error.message}`);
  process.exit(1);
});
