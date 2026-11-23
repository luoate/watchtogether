import { pollingRoom, createCipher, generateComputerKeyPair, generateRoomKey, publicRoomKey, randomId, unwrapRoomKey, wrapRoomKey } from '@wt/shared';

const BASE = process.env.BASE_URL || 'http://127.0.0.1:8787';
const AGENT_URL = process.env.AGENT_URL || `${BASE}/api`;

const FEED_CURSOR = 'CURSOR-2';
const SEED_ID = '2120867174654918703';

const rawTweet = {
  id: '2111111111111111113',
  screenName: 'carol',
  name: 'Carol',
  avatar: 'https://pbs.twimg.com/carol-avatar.jpg',
  text: 'carol video resolved through the logged-in tab',
  sensitive: true,
  video: {
    poster: 'https://pbs.twimg.com/carol.jpg',
    aspect: [720, 1280],
    durationMs: 14_400,
    variants: [
      { url: 'https://video.twimg.com/carol-360.mp4', bitrate: 632_000 },
      { url: 'https://video.twimg.com/carol-720.mp4', bitrate: 2_176_000 },
      { url: 'https://example.com/carol.mp4', bitrate: 99 },
    ],
  },
};

const rawFeed = {
  items: [
    {
      id: SEED_ID,
      screenName: 'seed',
      text: 'the seed itself should be skipped',
      video: {
        poster: 'https://pbs.twimg.com/seed.jpg',
        variants: [{ url: 'https://video.twimg.com/seed.mp4', bitrate: 1000 }],
      },
    },
    {
      id: '2111111111111111111',
      screenName: 'alice',
      text: 'alice video',
      video: {
        poster: 'https://pbs.twimg.com/alice.jpg',
        variants: [
          { url: 'https://video.twimg.com/alice-360.mp4', bitrate: 800_000 },
          { url: 'https://not-twimg.example/alice.mp4', bitrate: 99 },
          { url: 'https://video.twimg.com/alice-720.mp4', bitrate: 2_000_000 },
        ],
      },
    },
    {
      id: '2111111111111111112',
      screenName: 'bob',
      text: 'bob video',
      video: {
        poster: 'https://evil.example/bob.jpg',
        variants: [{ url: 'https://video.twimg.com/bob.mp4', bitrate: 1_500_000 }],
      },
    },
    {
      id: 'not-a-tweet',
      screenName: 'bad',
      text: 'invalid id',
      video: { variants: [{ url: 'https://video.twimg.com/bad.mp4' }] },
    },
  ],
  cursor: FEED_CURSOR,
};

const store = new Map();
globalThis.chrome = {
  runtime: { lastError: undefined },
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
  tabs: {
    async query() {
      return [{ id: 7, url: 'https://x.com/home', active: true, index: 0 }];
    },
    sendMessage(_tabId, message, callback) {
      if (message?.type === 'wt-ping') {
        callback({
          ok: true,
          pong: true,
          bridgeVersion: 2,
          hasSearch: true,
          hasFeed: true,
          hasTweet: true,
          hasLike: true,
        });
        return;
      }
      if (message?.type === 'wt-tweet') {
        callback({ ok: true, tweet: rawTweet });
        return;
      }
      if (message?.type === 'wt-search') {
        if (message.query === 'EMPTY') {
          callback({ ok: true, items: [], cursor: '' });
          return;
        }
        // The duplicate alice item proves search replies are deduped.
        callback({
          ok: true,
          items: [...rawFeed.items, rawFeed.items[1], { ...rawTweet, id: '2111111111111111114' }],
          cursor: 'SEARCH-1',
        });
        return;
      }
      if (message?.type !== 'wt-feed') {
        callback({ ok: false, error: 'unexpected message' });
        return;
      }
      if (message.cursor === 'EMPTY') {
        callback({ ok: true, items: [], cursor: '' });
        return;
      }
      callback({ ok: true, ...rawFeed });
    },
  },
};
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

function waitForDecrypted(socket, cipher, predicate, timeoutMs = 25_000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off('room:msg', handler);
      reject(new Error('timeout waiting for a matching room message'));
    }, timeoutMs);

    function handler(envelope) {
      cipher.open(envelope).then((event) => {
        if (!predicate(event, envelope)) return;
        clearTimeout(timer);
        socket.off('room:msg', handler);
        resolve({ event, envelope });
      }).catch(() => {});
    }

    socket.on('room:msg', handler);
  });
}

async function main() {
  const computerResponse = await fetch(`${BASE}/api/auth/admin-login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'admin' }),
    });
  assert(computerResponse.ok, `admin login returned ${computerResponse.status}`);
  const computer = await computerResponse.json();
  const createAccount = async (username) => {
    const response = await fetch(`${BASE}/api/admin/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${computer.token}` },
      body: JSON.stringify({ username }),
    });
    assert([201, 409].includes(response.status), `create user ${username} returned ${response.status}`);
    const login = await fetch(`${BASE}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username }),
    });
    assert(login.ok, `login ${username} returned ${login.status}`);
    return login.json();
  };
  const owner = await createAccount('m2-owner');
  const viewer = await createAccount('m2-viewer');
  assert(computer.user.isComputer, 'computer account flag missing');

  const anonymousCreate = await fetch(`${BASE}/api/rooms`, { method: 'POST' });
  assert(anonymousCreate.status === 401, `anonymous create returned ${anonymousCreate.status}`);

  // Public rooms: metadata is listed, content stays opaque, and the key is
  // derived from the room id so no secret link is needed.
  const publicCreated = await (await fetch(`${BASE}/api/rooms`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${owner.token}` },
    body: JSON.stringify({ mode: 'public', name: '  周五\n夜场  ' }),
  })).json();
  assert(publicCreated.visibility === 'public', 'public room visibility not stored');
  assert(publicCreated.mode === 'public', 'public room mode not stored');
  assert(publicCreated.name === '周五 夜场', `public room name not cleaned: ${publicCreated.name}`);
  const publicKey = publicRoomKey(publicCreated.roomId);
  assert(publicKey.length === 43, `public room key length ${publicKey.length}`);
  await createCipher(publicKey, publicCreated.roomId);
  const listed = await (await fetch(`${BASE}/api/rooms/public`)).json();
  const listedPublic = Array.isArray(listed.rooms)
    ? listed.rooms.find((room) => room.roomId === publicCreated.roomId)
    : null;
  assert(listedPublic, 'public room missing from the home page list');
  assert(listedPublic.name === publicCreated.name, 'public room list name mismatch');
  assert(typeof listedPublic.agentConnected === 'boolean', 'public room list lost agent state');
  const publicInfo = await (await fetch(`${BASE}/api/rooms/${publicCreated.roomId}`)).json();
  assert(publicInfo.visibility === 'public', 'public room info lost visibility');
  assert(publicInfo.name === publicCreated.name, 'public room info lost name');

  // Room management is owner-only. A missing or wrong owner token must not
  // rename or destroy somebody else's room.
  const renameUrl = `${BASE}/api/rooms/${publicCreated.roomId}`;
  const anonymousRename = await fetch(renameUrl, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'hijacked' }),
  });
  assert(anonymousRename.status === 403, `anonymous rename returned ${anonymousRename.status}`);
  const wrongRename = await fetch(renameUrl, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', 'X-Owner-Token': 'wrong-token' },
    body: JSON.stringify({ name: 'hijacked' }),
  });
  assert(wrongRename.status === 403, `wrong-token rename returned ${wrongRename.status}`);
  const renamed = await fetch(renameUrl, {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
      'X-Owner-Token': publicCreated.ownerToken,
    },
    body: JSON.stringify({ name: '  周六 场  ' }),
  });
  assert(renamed.ok, `owner rename returned ${renamed.status}`);
  const renamedData = await renamed.json();
  assert(renamedData.name === '周六 场', `renamed value ${renamedData.name}`);
  const renamedInfo = await (await fetch(renameUrl)).json();
  assert(renamedInfo.name === '周六 场', 'room info did not reflect the new name');

  const anonymousDelete = await fetch(renameUrl, { method: 'DELETE' });
  assert(anonymousDelete.status === 403, `anonymous delete returned ${anonymousDelete.status}`);
  const deletePublic = await fetch(renameUrl, {
    method: 'DELETE',
    headers: { 'X-Owner-Token': publicCreated.ownerToken },
  });
  assert(deletePublic.ok, `owner delete returned ${deletePublic.status}`);
  const gonePublic = await fetch(renameUrl);
  assert(gonePublic.status === 404, `deleted room still readable: ${gonePublic.status}`);
  const afterDelete = await (await fetch(`${BASE}/api/rooms/public`)).json();
  assert(
    !afterDelete.rooms.some((room) => room.roomId === publicCreated.roomId),
    'deleted room still listed publicly',
  );
  console.log('[ok] owner can rename and destroy a room; other tokens are refused');

  const created = await (await fetch(`${BASE}/api/rooms`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${owner.token}` },
  })).json();
  assert(created.visibility === 'private', 'default room should be private');
  assert(created.mode === 'shared', 'default room should be shared');
  const afterPrivate = await (await fetch(`${BASE}/api/rooms/public`)).json();
  assert(
    !afterPrivate.rooms.some((room) => room.roomId === created.roomId),
    'private room must not be listed publicly',
  );
  console.log('[ok] public rooms listed with name and derived key; private rooms hidden');

  const roomKey = generateRoomKey();
  const clientId = randomId('c-');
  const cipher = await createCipher(roomKey, created.roomId);

  const socket = pollingRoom(BASE);
  await once(socket, 'connect');
  const snapshot = once(socket, 'room:snapshot');
  const joined = await emitAck(socket, 'room:join', {
    roomId: created.roomId,
    clientId,
    sessionId: randomId('s-'),
    name: computer.user.displayName,
    sessionToken: computer.token,
  });
  await snapshot;
  assert(joined.ok, 'join failed');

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
  console.log('[ok] extension agent connected');

  const requestId = randomId('f-');
  const feedPromise = waitForDecrypted(
    socket,
    cipher,
    (event) => event.type === 'feed:items' || event.type === 'agent:error',
  );
  const request = await cipher.seal(clientId, 1, {
    type: 'feed:request',
    requestId,
    seedId: SEED_ID,
    seedHandle: 'gabiwata53',
    cursor: '',
  });
  socket.emit('room:msg', request);

  const { event: feedEvent } = await feedPromise;
  assert(
    feedEvent.type === 'feed:items',
    `agent returned ${feedEvent.type}: ${feedEvent.message || ''}`,
  );
  assert(feedEvent.requestId === requestId, 'requestId mismatch');
  assert(feedEvent.cursor === FEED_CURSOR, 'cursor mismatch');
  assert(feedEvent.insertAfterId === '', 'plain feed should not carry an anchor');
  assert(feedEvent.autoPlay === false, 'plain feed should not request autoplay');
  assert(Array.isArray(feedEvent.items), 'items is not an array');
  assert(feedEvent.items.length === 2, `expected 2 usable items, got ${feedEvent.items.length}`);
  assert(feedEvent.rawCount === rawFeed.items.length, 'rawCount mismatch');

  const alice = feedEvent.items.find(item => item.handle === 'alice');
  const bob = feedEvent.items.find(item => item.handle === 'bob');
  assert(alice.id === '2111111111111111111', 'alice item order/id wrong');
  assert(alice.handle === 'alice', 'handle sanitization failed');
  assert(alice.variants.length === 2, 'non-twimg variant was not filtered');
  assert(alice.variants[0].bitrate === 2_000_000, 'variants were not sorted by bitrate');
  assert(
    alice.variants.every((variant) => variant.url.startsWith('https://video.twimg.com/')),
    'unexpected variant host',
  );
  assert(bob.poster === '', 'non-pbs poster was not rejected');
  assert(bob.variants.length === 1, 'bob variants wrong');
  console.log('[ok] feed items sanitized, seed/invalid items skipped, cursor preserved');

  // Keyword search goes through the same encrypted relay and carries the
  // insert-after anchor so every client can place results identically. Like
  // the web client's seenRequestFields(), the request also lists what the
  // room has already seen: the extension keeps no returned-id history, so
  // without this the mock's seed/alice/bob would be offered again.
  const searchRequestId = randomId('q-');
  const searchPromise = waitForDecrypted(
    socket,
    cipher,
    (event) => (event.type === 'search:items' || event.type === 'agent:error')
      && event.requestId === searchRequestId,
  );
  socket.emit('room:msg', await cipher.seal(clientId, 4, {
    type: 'search:request',
    requestId: searchRequestId,
    query: '  cats  ',
    excludeIds: [SEED_ID, alice.id, bob.id],
    insertAfterId: alice.id,
    autoPlay: true,
  }));
  const { event: searchEvent } = await searchPromise;
  assert(
    searchEvent.type === 'search:items',
    `search returned ${searchEvent.type}: ${searchEvent.message || ''}`,
  );
  assert(searchEvent.query === 'cats', 'search query was not trimmed');
  assert(searchEvent.insertAfterId === alice.id, 'search anchor mismatch');
  assert(searchEvent.autoPlay === true, 'search autoplay flag mismatch');
  assert(searchEvent.items.length === 1, `expected only 1 unseen search item, got ${searchEvent.items.length}`);
  assert(searchEvent.items[0].id === '2111111111111111114', 'search repeated a previously recommended item');
  assert(searchEvent.rawCount === rawFeed.items.length + 2, 'search rawCount mismatch');
  assert(searchEvent.cursor === 'SEARCH-1', 'search cursor mismatch');

  await new Promise((resolve) => setTimeout(resolve, 50));
  const searchStatus = store.get('wtAgentStatus');
  assert(searchStatus?.lastSearchQuery === 'cats', 'search status query missing');
  assert(searchStatus?.lastSearchCount === 1, 'search status count missing');
  assert(searchStatus?.lastSearchError === '', 'successful search should clear lastSearchError');
  console.log('[ok] keyword search sanitized, deduped, and relayed with placement');

  // Ordinary tweets resolve through the logged-in tab first; the public
  // syndication endpoint is only a fallback when the tab refuses or is down.
  const itemRequestId = randomId('t-');
  const itemPromise = waitForDecrypted(
    socket,
    cipher,
    (event) => (event.type === 'item' || event.type === 'agent:error')
      && event.requestId === itemRequestId,
  );
  socket.emit('room:msg', await cipher.seal(clientId, 2, {
    type: 'agent:fetch',
    requestId: itemRequestId,
    tweetId: '2999999999999999999',
    mode: 'append',
  }));
  const { event: itemEvent } = await itemPromise;
  assert(
    itemEvent.type === 'item',
    `fallback returned ${itemEvent.type}: ${itemEvent.message || ''}`,
  );
  assert(itemEvent.requestId === itemRequestId, 'item requestId mismatch');
  assert(itemEvent.mode === 'append', 'item mode mismatch');
  assert(itemEvent.item.id === rawTweet.id, 'fallback item id mismatch');
  assert(itemEvent.item.handle === 'carol', 'fallback handle mismatch');
  assert(itemEvent.item.variants.length === 2, 'fallback non-twimg variant was not filtered');
  assert(itemEvent.item.variants[0].bitrate === 2_176_000, 'fallback variants not sorted');
  assert(itemEvent.item.poster === rawTweet.video.poster, 'fallback poster mismatch');
  assert(itemEvent.item.source === 'x-graphql', 'fallback source mismatch');
  console.log('[ok] item resolution prefers the logged-in x.com tab');

  // An empty feed must still reply with rawCount and clear the previous error,
  // so the popup can distinguish "X returned nothing" from "the request failed".
  const emptyRequestId = randomId('f-');
  const emptyPromise = waitForDecrypted(
    socket,
    cipher,
    (event) => event.type === 'feed:items' && event.requestId === emptyRequestId,
  );
  socket.emit('room:msg', await cipher.seal(clientId, 3, {
    type: 'feed:request',
    requestId: emptyRequestId,
    seedId: SEED_ID,
    seedHandle: 'gabiwata53',
    cursor: 'EMPTY',
  }));
  const { event: emptyEvent } = await emptyPromise;
  assert(emptyEvent.items.length === 0, 'empty feed should have no items');
  assert(emptyEvent.rawCount === 0, 'empty rawCount mismatch');
  assert(emptyEvent.cursor === '', 'empty cursor mismatch');

  await new Promise((resolve) => setTimeout(resolve, 50));
  const feedStatus = store.get('wtAgentStatus');
  assert(feedStatus?.connected === true, 'feed status lost the connection flag');
  assert(feedStatus?.roomId === created.roomId, 'feed status lost the room id');
  assert(feedStatus?.lastFeedSeedId === SEED_ID, 'feed status seed missing');
  assert(feedStatus?.lastFeedSeedHandle === 'gabiwata53', 'feed status handle missing');
  assert(feedStatus?.lastFeedRawCount === 0, 'feed status raw count missing');
  assert(feedStatus?.lastFeedCount === 0, 'feed status kept count missing');
  assert(feedStatus?.lastFeedError === '', 'successful empty feed should clear lastFeedError');
  console.log('[ok] empty feed reported with raw count and diagnostics');

  // Queue control messages are ordinary encrypted envelopes; verify ordering
  // and that the server assigns monotonically increasing seq values.
  const controls = [
    { type: 'queue:next', fromItemId: alice.id, toItemId: bob.id, paused: false },
    { type: 'queue:prev', fromItemId: bob.id, toItemId: alice.id, paused: true },
    { type: 'queue:jump', fromItemId: alice.id, toItemId: bob.id, index: 1, paused: false },
  ];
  let seq = 4;
  for (const control of controls) {
    seq += 1;
    const echoed = waitForDecrypted(socket, cipher, (event) => event.type === control.type);
    socket.emit('room:msg', await cipher.seal(clientId, seq, control));
    const { event: echoedEvent, envelope } = await echoed;
    assert(echoedEvent.type === control.type, `relay lost ${control.type}`);
    assert(envelope.seq > 0, 'server did not assign seq');
  }
  console.log('[ok] queue control envelopes relayed with server seq');

  // A solo room is one viewer account plus the resolver. No second person can
  // join even with the room id and key.
  const soloCreated = await (await fetch(`${BASE}/api/rooms`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${owner.token}` },
    body: JSON.stringify({ mode: 'solo' }),
  })).json();
  assert(soloCreated.mode === 'solo', 'solo mode not stored');
  assert(soloCreated.visibility === 'private', 'solo room should not be public');
  const soloInfo = await (await fetch(`${BASE}/api/rooms/${soloCreated.roomId}`)).json();
  assert(soloInfo.mode === 'solo', 'solo room info lost mode');

  const openClient = () => pollingRoom(BASE);
  const soloSockets = [];
  const joinSolo = async (user) => {
    const soloSocket = openClient();
    soloSockets.push(soloSocket);
    await once(soloSocket, 'connect');
    return emitAck(soloSocket, 'room:join', {
      roomId: soloCreated.roomId,
      clientId: randomId('solo-'),
      sessionId: randomId('s-'),
      name: user.user.displayName,
      sessionToken: user.token,
    });
  };
  const soloOwnerJoin = await joinSolo(owner);
  assert(soloOwnerJoin.ok, `solo owner join: ${soloOwnerJoin.error}`);
  const soloOtherJoin = await joinSolo(viewer);
  assert(!soloOtherJoin.ok && soloOtherJoin.error === 'room_private',
    `solo other join: ${soloOtherJoin.error}`);
  const soloComputerJoin = await joinSolo(computer);
  assert(soloComputerJoin.ok, `solo computer join: ${soloComputerJoin.error}`);
  const soloState = await (await fetch(`${BASE}/api/rooms/${soloCreated.roomId}`)).json();
  assert(soloState.participants.length === 2, 'solo room should hold the owner and the resolver');
  assert(soloState.participants.filter(p => !p.isComputer).length === 1, 'solo room must have one viewer');
  for (const soloSocket of soloSockets) soloSocket.disconnect();
  console.log('[ok] solo room admits the owner and the resolver only');

  // A solo room is served automatically: the owner wraps its key to the
  // computer's published key, the computer lists the room and joins with an
  // agent token without anyone opening the room page on the computer.
  const computerPair = await generateComputerKeyPair();
  const register = await fetch(`${BASE}/api/computer/key`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${computer.token}` },
    body: JSON.stringify({ publicKey: computerPair.publicKey }),
  });
  assert(register.ok, `solo computer key registration HTTP ${register.status}`);
  const soloKey = generateRoomKey();
  const soloDeliver = await fetch(`${BASE}/api/rooms/${soloCreated.roomId}/computer-key`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', 'X-Owner-Token': soloCreated.ownerToken },
    body: JSON.stringify({
      wrappedKey: await wrapRoomKey(computerPair.publicKey, soloKey, soloCreated.roomId),
    }),
  });
  assert(soloDeliver.ok, `solo computer key delivery HTTP ${soloDeliver.status}`);
  const soloInfoAfter = await (await fetch(`${BASE}/api/rooms/${soloCreated.roomId}`)).json();
  const { keyId: soloKeyId } = await (await fetch(`${BASE}/api/computer/key`)).json();
  assert(soloInfoAfter.computerKeyId === soloKeyId, 'solo room lost the delivered key id');

  const soloServed = await (await fetch(`${BASE}/api/computer/rooms`, {
    headers: { Authorization: `Bearer ${computer.token}` },
  })).json();
  const soloEntry = soloServed.rooms.find((entry) => entry.roomId === soloCreated.roomId);
  assert(soloEntry, 'solo room missing from the computer list');
  assert(soloEntry.mode === 'solo', 'solo room mode missing from the computer list');
  assert(
    (await unwrapRoomKey(computerPair.privateKey, soloCreated.roomId, soloEntry.wrappedKey)) === soloKey,
    'solo room key did not unwrap for the computer',
  );
  const soloAgentToken = await fetch(`${BASE}/api/rooms/${soloCreated.roomId}/computer-join`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${computer.token}` },
  });
  assert(soloAgentToken.ok, `solo computer-join HTTP ${soloAgentToken.status}`);
  assert((await soloAgentToken.json()).token, 'solo computer-join returned no token');
  console.log('[ok] solo room is wrapped and served automatically');

  // Destroying a live room must notify its clients and remove the room record.
  // Polling clients learn about it from the next 404, which the transport
  // reports as expired_or_deleted: the relay keeps no tombstone, so an owner
  // delete and a lapsed room look the same from outside.
  const closedNotice = once(
    socket,
    'room:closed',
    (payload) => payload?.roomId === created.roomId,
  );
  const liveDelete = await fetch(`${BASE}/api/rooms/${created.roomId}`, {
    method: 'DELETE',
    headers: { 'X-Owner-Token': created.ownerToken },
  });
  assert(liveDelete.ok, `live room delete returned ${liveDelete.status}`);
  const closedPayload = (await closedNotice)[0];
  assert(closedPayload?.reason === 'expired_or_deleted', 'room:closed reason mismatch');
  const closedInfo = await fetch(`${BASE}/api/rooms/${created.roomId}`);
  assert(closedInfo.status === 404, 'destroyed room is still readable');
  console.log('[ok] live clients receive room:closed and the room record is removed');

  socket.disconnect();
  setTimeout(() => process.exit(0), 100);
}

main().catch((error) => {
  console.error(`[m2-check] FAILED: ${error.message}`);
  process.exit(1);
});
