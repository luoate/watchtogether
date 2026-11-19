import { PollingAgent, pollingRoom } from '@wt/shared';
import {
  createCipher,
  generateComputerKeyPair,
  generateRoomKey,
  randomId,
  unwrapRoomKey,
  wrapRoomKey,
} from '@wt/shared';

const BASE = (process.env.BASE_URL || 'http://127.0.0.1:8787').replace(/\/$/, '');
const WAIT_MS = 15_000;

function fail(message) {
  throw new Error(message);
}

function assert(condition, message) {
  if (!condition) fail(message);
}

function once(socket, event, timeoutMs = WAIT_MS) {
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

function emitAck(socket, event, payload, timeoutMs = WAIT_MS) {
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

async function post(path, token, payload) {
  return fetch(`${BASE}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(payload || {}),
  });
}

async function until(check, message, timeoutMs = WAIT_MS) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  fail(message);
}

async function main() {
  console.log(`[m0] server ${BASE}`);
  const health = await (await fetch(`${BASE}/api/health`)).json();
  assert(health.ok, 'health check failed');
  assert(health.transport === 'https-polling', `unexpected transport: ${health.transport}`);

  const anonymousCreate = await fetch(`${BASE}/api/rooms`, { method: 'POST' });
  assert(anonymousCreate.status === 401, `anonymous create returned ${anonymousCreate.status}`);

  // The Worker never auto-creates accounts: an admin creates seats, then each
  // seat logs in. admin/admin maps to the preset computer account.
  const admin = await (async () => {
    const response = await post('/api/auth/admin-login', null, { username: 'admin', password: 'admin' });
    assert(response.ok, `admin login returned ${response.status}`);
    return response.json();
  })();
  const login = async (username) => {
    const response = await post('/api/auth/login', null, { username });
    assert(response.ok, `login ${username} returned ${response.status}`);
    return response.json();
  };
  const account = async (username) => {
    const created = await post('/api/admin/users', admin.token, { username });
    assert(created.status === 201 || created.status === 409, `create ${username} returned ${created.status}`);
    return login(username);
  };
  const owner = await account('m0-owner');
  const viewer = await account('m0-viewer');
  const computer = admin;
  assert(computer.user.isComputer, 'computer account is not marked as computer');

  const createdResponse = await post('/api/rooms', owner.token);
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

  const socket1 = pollingRoom(BASE);
  const socket2 = pollingRoom(BASE);
  const socket4 = pollingRoom(BASE);

  const anonymousJoin = await post(`/api/rooms/${room.roomId}/join`, null, {
    kind: 'web',
    clientId: randomId('anon-'),
    sessionId: randomId('s-'),
  });
  assert(anonymousJoin.status === 401, `anonymous join returned ${anonymousJoin.status}`);
  assert((await anonymousJoin.json()).error === 'auth_required', 'anonymous join was not rejected as auth_required');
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

  const receiveFromClient = once(socket2, 'room:msg');
  const chatEnvelope = await cipher1.seal(client1, 1, { type: 'chat', text: 'm0-hello' });
  await socket1.emit('room:msg', chatEnvelope);
  const [receivedEnvelope] = await receiveFromClient;
  const receivedEvent = await cipher2.open(receivedEnvelope);
  assert(receivedEvent.type === 'chat', 'wrong decrypted type');
  assert(receivedEvent.text === 'm0-hello', 'wrong decrypted text');
  assert(receivedEnvelope.seq >= 1, 'missing server seq');
  assert(!JSON.stringify(receivedEnvelope).includes('m0-hello'), 'plaintext leaked to server envelope');
  console.log(`[ok] encrypted relay (seq=${receivedEnvelope.seq}, ${receivedEnvelope.ciphertext.length} B ciphertext)`);

  const tokenResponse = await emitAck(socket4, 'agent:token:request', undefined);
  assert(tokenResponse.ok && tokenResponse.token, 'agent token failed');
  const viewerTokenAttempt = await emitAck(socket1, 'agent:token:request', undefined);
  assert(!viewerTokenAttempt.ok && viewerTokenAttempt.error === 'computer_only',
    'a viewer account received an agent token');

  const agentClientId = randomId('agent-');
  const agent = new PollingAgent(BASE, agentClientId);
  const agentOnline = once(socket1, 'agent:status');
  agent.send(JSON.stringify({
    type: 'agent:hello',
    roomId: room.roomId,
    roomToken: tokenResponse.token,
  }));
  const [agentStatus] = await agentOnline;
  assert(agentStatus.connected === true, 'agent never appeared online');
  console.log('[ok] polling agent authenticated');

  const fromAgent = once(socket1, 'room:msg');
  const agentEnvelope = await agentCipher.seal(agentClientId, 1, { type: 'chat', text: 'from-agent' });
  await agent.send(JSON.stringify({ type: 'agent:msg', envelope: agentEnvelope }));
  const [agentBroadcast] = await fromAgent;
  const agentEvent = await cipher1.open(agentBroadcast);
  assert(agentEvent.type === 'chat' && agentEvent.text === 'from-agent', 'agent relay failed');
  console.log(`[ok] agent -> room relay (seq=${agentBroadcast.seq})`);

  // The global computer resolver registers one long-lived key. Owners wrap
  // room keys to it; the computer lists and unwraps them without a per-room
  // pairing step.
  const computerPair = await generateComputerKeyPair();
  const register = await post('/api/computer/key', computer.token, { publicKey: computerPair.publicKey });
  assert(register.ok, `register computer key HTTP ${register.status}`);
  const { keyId } = await register.json();
  const keyInfo = await (await fetch(`${BASE}/api/computer/key`)).json();
  assert(keyInfo.keyId === keyId, 'computer key id mismatch');
  assert(keyInfo.online, 'computer must be online right after registration');

  const viewerRegister = await post('/api/computer/key', viewer.token, { publicKey: computerPair.publicKey });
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
  const secondComputer = await (async () => {
    const response = await post('/api/auth/admin-login', null, { username: 'admin', password: 'admin' });
    assert(response.ok, `second computer login returned ${response.status}`);
    return response.json();
  })();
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
  const secondResponse = await post('/api/rooms', owner.token);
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

  const computerJoin = await post(`/api/rooms/${room.roomId}/computer-join`, computer.token);
  assert(computerJoin.ok, `computer join HTTP ${computerJoin.status}`);
  const computerToken = await computerJoin.json();
  assert(computerToken.token, 'computer join returned no agent token');
  const computerAgentId = randomId('pc-agent-');
  const computerAgent = new PollingAgent(BASE, computerAgentId);
  computerAgent.send(JSON.stringify({
    type: 'agent:hello',
    roomId: room.roomId,
    roomToken: computerToken.token,
  }));
  // Another agent is already online, so agent:status will not change; a relayed
  // message is the proof that this agent's token was accepted.
  const computerCipher = await createCipher(roomKey, room.roomId);
  await until(() => computerAgent.session?.connected === true, 'computer agent never joined');
  const fromComputerAgent = once(socket1, 'room:msg');
  await computerAgent.send(JSON.stringify({
    type: 'agent:msg',
    envelope: await computerCipher.seal(computerAgentId, 1, { type: 'chat', text: 'from-computer' }),
  }));
  const [computerBroadcast] = await fromComputerAgent;
  const computerEvent = await cipher1.open(computerBroadcast);
  assert(computerEvent.text === 'from-computer', 'computer agent relay failed');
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
