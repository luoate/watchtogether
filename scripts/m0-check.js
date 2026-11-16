import { io } from 'socket.io-client';
import { WebSocket as NodeWebSocket } from 'ws';
import {
  createCipher,
  generateComputerKeyPair,
  generateRoomKey,
  randomId,
  unwrapRoomKey,
  wrapRoomKey,
} from '@wt/shared';

const BASE = process.env.BASE_URL || 'http://localhost:8080';
const AGENT_URL = process.env.AGENT_URL
  || BASE.replace(/^http/, 'ws').replace(/\/$/, '').replace(/:8080$/, ':8081') + '/agent';

function fail(message) {
  throw new Error(message);
}

function assert(condition, message) {
  if (!condition) fail(message);
}

function once(socket, event, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off(event, handler);
      reject(new Error(`timeout waiting for ${event}`));
    }, timeoutMs);
    function handler(...args) {
      clearTimeout(timer);
      resolve(args);
    }
    socket.once(event, handler);
  });
}

async function waitConnected(socket) {
  if (socket.connected) return;
  await once(socket, 'connect');
}

function emitAck(socket, event, payload, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      reject(new Error(`timeout waiting for ack: ${event}`));
    }, timeoutMs);
    socket.emit(event, payload, (response) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(response);
    });
  });
}

function openAgent(url) {
  return new Promise((resolve, reject) => {
    const agent = new NodeWebSocket(url);
    const timer = setTimeout(() => {
      agent.terminate();
      reject(new Error(`timeout connecting ${url}`));
    }, 4000);
    agent.once('open', () => {
      clearTimeout(timer);
      resolve(agent);
    });
    agent.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

function waitAgentSnapshot(agent, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      agent.off('message', handler);
      reject(new Error('timeout waiting for agent:snapshot'));
    }, timeoutMs);
    function handler(raw) {
      let message;
      try {
        message = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (message.type !== 'agent:snapshot') return;
      clearTimeout(timer);
      agent.off('message', handler);
      resolve(message);
    }
    agent.on('message', handler);
  });
}

async function main() {
  console.log(`[m0] server ${BASE}`);
  const health = await (await fetch(`${BASE}/api/health`)).json();
  assert(health.ok, 'health check failed');

  const anonymousCreate = await fetch(`${BASE}/api/rooms`, { method: 'POST' });
  assert(anonymousCreate.status === 401, `anonymous create returned ${anonymousCreate.status}`);
  const account = async (username) => {
    const response = await fetch(`${BASE}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username }),
    });
    assert(response.ok, `login ${username} returned ${response.status}`);
    return response.json();
  };
  const owner = await account('m0-owner');
  const viewer = await account('m0-viewer');
  const computer = await account('computer');
  assert(computer.user.isComputer, 'computer account is not marked as computer');

  const createdResponse = await fetch(`${BASE}/api/rooms`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${owner.token}` },
  });
  assert(createdResponse.ok, `create room HTTP ${createdResponse.status}`);
  const room = await createdResponse.json();
  assert(/^[A-Z0-9]{6}$/.test(room.roomId), 'bad room id');
  console.log(`[ok] room ${room.roomId}`);

  const roomKey = generateRoomKey();
  const client1 = randomId('c1-');
  const client2 = randomId('c2-');
  const cipher1 = await createCipher(roomKey, room.roomId);
  const cipher2 = await createCipher(roomKey, room.roomId);
  const agentCipher = await createCipher(roomKey, room.roomId);

  const socket1 = io(BASE, { transports: ['websocket'], reconnection: false });
  const socket2 = io(BASE, { transports: ['websocket'], reconnection: false });
  const socket3 = io(BASE, { transports: ['websocket'], reconnection: false });
  const socket4 = io(BASE, { transports: ['websocket'], reconnection: false });
  await Promise.all([waitConnected(socket1), waitConnected(socket2), waitConnected(socket3), waitConnected(socket4)]);

  const anonymousJoin = await emitAck(socket3, 'room:join', {
    roomId: room.roomId,
    clientId: randomId('anon-'),
    sessionId: randomId('s-'),
  });
  assert(!anonymousJoin.ok && anonymousJoin.error === 'auth_required', `anonymous join: ${anonymousJoin.error}`);
  socket3.disconnect();
  console.log('[ok] room creation and joining require an account');

  const snapshot1 = once(socket1, 'room:snapshot');
  const join1 = await emitAck(socket1, 'room:join', {
    roomId: room.roomId,
    clientId: client1,
    sessionId: randomId('s1-'),
    name: owner.user.displayName,
    sessionToken: owner.token,
  });
  assert(join1.ok, `join1: ${join1.error}`);
  await snapshot1;

  const snapshot2 = once(socket2, 'room:snapshot');
  const join2 = await emitAck(socket2, 'room:join', {
    roomId: room.roomId,
    clientId: client2,
    sessionId: randomId('s2-'),
    name: viewer.user.displayName,
    sessionToken: viewer.token,
  });
  assert(join2.ok, `join2: ${join2.error}`);
  await snapshot2;

  const snapshotComputer = once(socket4, 'room:snapshot');
  const joinComputer = await emitAck(socket4, 'room:join', {
    roomId: room.roomId,
    clientId: randomId('pc-'),
    sessionId: randomId('s4-'),
    name: computer.user.displayName,
    sessionToken: computer.token,
  });
  assert(joinComputer.ok, `computer join: ${joinComputer.error}`);
  const computerSnapshot = (await snapshotComputer)[0];
  assert(computerSnapshot.participants.filter(p => !p.isComputer).length === 2,
    'computer account must not count as a viewer');
  console.log('[ok] two viewer clients and the computer resolver joined');

  const receiveFromClient = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('client relay timeout')), 4000);
    socket2.on('room:msg', async (envelope) => {
      try {
        const event = await cipher2.open(envelope);
        clearTimeout(timer);
        resolve({ envelope, event });
      } catch (error) {
        clearTimeout(timer);
        reject(error);
      }
    });
  });

  const chatEnvelope = await cipher1.seal(client1, 1, { type: 'chat', text: 'm0-hello' });
  socket1.emit('room:msg', chatEnvelope);
  const received = await receiveFromClient;
  assert(received.event.type === 'chat', 'wrong decrypted type');
  assert(received.event.text === 'm0-hello', 'wrong decrypted text');
  assert(received.envelope.seq >= 1, 'missing server seq');
  assert(!JSON.stringify(received.envelope).includes('m0-hello'), 'plaintext leaked to server envelope');
  console.log(`[ok] encrypted relay (seq=${received.envelope.seq}, ${received.envelope.ciphertext.length} B ciphertext)`);

  const tokenResponse = await emitAck(socket4, 'agent:token:request', undefined);
  assert(tokenResponse.ok && tokenResponse.token, 'agent token failed');
  const viewerTokenAttempt = await emitAck(socket1, 'agent:token:request', undefined);
  assert(!viewerTokenAttempt.ok && viewerTokenAttempt.error === 'computer_only',
    'a viewer account received an agent token');

  const agent = await openAgent(AGENT_URL);
  const agentSnapshot = waitAgentSnapshot(agent);
  agent.send(JSON.stringify({
    type: 'agent:hello',
    roomId: room.roomId,
    roomToken: tokenResponse.token,
  }));
  await agentSnapshot;
  console.log('[ok] raw WebSocket agent authenticated');

  const fromAgent = once(socket1, 'room:msg');
  const agentEnvelope = await agentCipher.seal('agent', 1, { type: 'chat', text: 'from-agent' });
  agent.send(JSON.stringify({ type: 'agent:msg', envelope: agentEnvelope }));
  const [agentBroadcast] = await fromAgent;
  const agentEvent = await cipher1.open(agentBroadcast);
  assert(agentEvent.type === 'chat' && agentEvent.text === 'from-agent', 'agent relay failed');
  console.log(`[ok] agent -> room relay (seq=${agentBroadcast.seq})`);

  // The global computer resolver registers one long-lived key. Owners wrap
  // room keys to it; the computer lists and unwraps them without a per-room
  // pairing step.
  const computerPair = await generateComputerKeyPair();
  const register = await fetch(`${BASE}/api/computer/key`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${computer.token}`,
    },
    body: JSON.stringify({ publicKey: computerPair.publicKey }),
  });
  assert(register.ok, `register computer key HTTP ${register.status}`);
  const { keyId } = await register.json();
  const keyInfo = await (await fetch(`${BASE}/api/computer/key`)).json();
  assert(keyInfo.keyId === keyId, 'computer key id mismatch');
  assert(keyInfo.online, 'computer must be online right after registration');

  const viewerRegister = await fetch(`${BASE}/api/computer/key`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${viewer.token}`,
    },
    body: JSON.stringify({ publicKey: computerPair.publicKey }),
  });
  assert(viewerRegister.status === 403, 'a viewer account registered a computer key');
  console.log('[ok] only the computer account owns the resolver key');

  // Computer settings are account-wide. A second login for the same computer
  // account must see the first endpoint's saved values.
  const initialSettingsResponse = await fetch(`${BASE}/api/computer/settings`, {
    headers: { Authorization: `Bearer ${computer.token}` },
  });
  assert(initialSettingsResponse.ok, `computer settings HTTP ${initialSettingsResponse.status}`);
  const initialSettings = await initialSettingsResponse.json();
  assert(JSON.stringify(initialSettings.settings) === JSON.stringify({
    exploreTopics: [],
    relatedEnabled: true,
    exploreEnabled: true,
    autoOpenXTab: true,
  }), 'unexpected default computer settings');
  const viewerSettings = await fetch(`${BASE}/api/computer/settings`, {
    headers: { Authorization: `Bearer ${viewer.token}` },
  });
  assert(viewerSettings.status === 403, 'a viewer account read computer settings');
  const settingsResponse = await fetch(`${BASE}/api/computer/settings`, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${computer.token}`,
    },
    body: JSON.stringify({
      exploreTopics: 'Cats, space\ncats，music',
      relatedEnabled: false,
      exploreEnabled: true,
      autoOpenXTab: false,
    }),
  });
  assert(settingsResponse.ok, `save computer settings HTTP ${settingsResponse.status}`);
  const savedSettings = await settingsResponse.json();
  assert(JSON.stringify(savedSettings.settings) === JSON.stringify({
    exploreTopics: ['Cats', 'space', 'music'],
    relatedEnabled: false,
    exploreEnabled: true,
    autoOpenXTab: false,
  }), 'computer settings were not normalized');
  const secondComputer = await account('computer');
  const rereadSettings = await (await fetch(`${BASE}/api/computer/settings`, {
    headers: { Authorization: `Bearer ${secondComputer.token}` },
  })).json();
  assert(JSON.stringify(rereadSettings.settings) === JSON.stringify(savedSettings.settings),
    'a second computer login saw different settings');
  console.log('[ok] computer settings are normalized and shared by every endpoint on the account');

  const deliver = await fetch(`${BASE}/api/rooms/${room.roomId}/computer-key`, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      'X-Owner-Token': room.ownerToken,
    },
    body: JSON.stringify({
      wrappedKey: await wrapRoomKey(computerPair.publicKey, roomKey, room.roomId),
    }),
  });
  assert(deliver.ok, `deliver computer key HTTP ${deliver.status}`);

  const viewerDeliver = await fetch(`${BASE}/api/rooms/${room.roomId}/computer-key`, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${viewer.token}`,
    },
    body: JSON.stringify({
      wrappedKey: await wrapRoomKey(computerPair.publicKey, roomKey, room.roomId),
    }),
  });
  assert(viewerDeliver.status === 403, 'a non-owner delivered a room key');

  const stalePair = await generateComputerKeyPair();
  const staleDeliver = await fetch(`${BASE}/api/rooms/${room.roomId}/computer-key`, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      'X-Owner-Token': room.ownerToken,
    },
    body: JSON.stringify({
      wrappedKey: await wrapRoomKey(stalePair.publicKey, roomKey, room.roomId),
    }),
  });
  assert(staleDeliver.status === 409, 'a stale computer key was accepted');
  console.log('[ok] room keys are delivered only to the registered computer key');

  const viewerRooms = await fetch(`${BASE}/api/computer/rooms`, {
    headers: { Authorization: `Bearer ${viewer.token}` },
  });
  assert(viewerRooms.status === 403, 'a viewer account listed computer rooms');

  const roomsResponse = await fetch(`${BASE}/api/computer/rooms`, {
    headers: { Authorization: `Bearer ${computer.token}` },
  });
  assert(roomsResponse.ok, `computer rooms HTTP ${roomsResponse.status}`);
  const servedRooms = await roomsResponse.json();
  assert(JSON.stringify(servedRooms.settings) === JSON.stringify(savedSettings.settings),
    'room list did not include the account settings');
  const served = servedRooms.rooms.find((entry) => entry.roomId === room.roomId);
  assert(served, 'delivered room missing from the computer room list');
  assert(served.wrappedKey.keyId === keyId, 'room list exposes a stale wrapper');
  assert(
    (await unwrapRoomKey(computerPair.privateKey, room.roomId, served.wrappedKey)) === roomKey,
    'the computer could not unwrap the delivered room key',
  );

  // A second room is picked up from the same list, no extra pairing needed.
  const secondResponse = await fetch(`${BASE}/api/rooms`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${owner.token}` },
  });
  const secondRoom = await secondResponse.json();
  const secondKey = generateRoomKey();
  const secondDeliver = await fetch(`${BASE}/api/rooms/${secondRoom.roomId}/computer-key`, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      'X-Owner-Token': secondRoom.ownerToken,
    },
    body: JSON.stringify({
      wrappedKey: await wrapRoomKey(computerPair.publicKey, secondKey, secondRoom.roomId),
    }),
  });
  assert(secondDeliver.ok, `second delivery HTTP ${secondDeliver.status}`);
  const servedBoth = await (await fetch(`${BASE}/api/computer/rooms`, {
    headers: { Authorization: `Bearer ${computer.token}` },
  })).json();
  const servedIds = new Set(servedBoth.rooms.map((entry) => entry.roomId));
  assert(servedIds.has(room.roomId) && servedIds.has(secondRoom.roomId),
    'the computer does not serve both rooms');
  const secondServed = servedBoth.rooms.find((entry) => entry.roomId === secondRoom.roomId);
  assert(
    (await unwrapRoomKey(computerPair.privateKey, secondRoom.roomId, secondServed.wrappedKey)) === secondKey,
    'the second room key did not unwrap',
  );
  console.log('[ok] one computer serves two rooms with independently wrapped keys');

  const computerJoin = await fetch(`${BASE}/api/rooms/${room.roomId}/computer-join`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${computer.token}` },
  });
  assert(computerJoin.ok, `computer join HTTP ${computerJoin.status}`);
  const computerToken = await computerJoin.json();
  assert(computerToken.token, 'computer join returned no agent token');
  const computerAgent = await openAgent(AGENT_URL);
  const computerAgentSnapshot = waitAgentSnapshot(computerAgent);
  computerAgent.send(JSON.stringify({
    type: 'agent:hello',
    roomId: room.roomId,
    roomToken: computerToken.token,
  }));
  await computerAgentSnapshot;
  computerAgent.close();
  console.log('[ok] the computer exchanges its account for a room agent session');

  agent.close();
  socket1.disconnect();
  socket2.disconnect();
  socket4.disconnect();
  console.log('[m0] all checks passed');
}

main()
  .then(() => setTimeout(() => process.exit(0), 100))
  .catch((error) => {
    console.error(`[m0] FAILED: ${error.message}`);
    process.exit(1);
  });
