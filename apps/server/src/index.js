import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import express from 'express';
import { Server as SocketServer } from 'socket.io';
import { WebSocketServer } from 'ws';
import {
  ENVELOPE_LOG_LIMIT,
  LIBRARY_BODY_MAX_BYTES,
  MAX_ENVELOPE_BYTES,
  ROOM_CAPACITY,
  ROOM_ID_ALPHABET,
  cleanName,
  isValidClientId,
} from '@wt/shared';
import {
  computerKeyInfo,
  computerUser,
  createManagedUser,
  deleteManagedUser,
  getComputerSettings,
  listManagedUsers,
  loginAdmin,
  loginUser,
  publicUser,
  setComputerPublicKey,
  setComputerSettings,
  touchComputer,
  userById,
  userForToken,
} from './accounts.js';
import { listLibrary, saveLibrary } from './library.js';

const PORT = Number(process.env.PORT || 8080);
const AGENT_PORT = Number(process.env.AGENT_PORT || 8081);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const B64URL = /^[A-Za-z0-9_-]+$/;
const MAX_CIPHERTEXT_CHARS = Math.ceil(MAX_ENVELOPE_BYTES * 1.4) + 128;
const SIGNAL_TTL_MS = 10_000;
const SIGNAL_INTERVAL_MS = 250;
const SIGNAL_SMALL_MAX_CHARS = 16_384;
const SIGNAL_SLOTS = new Set(['status', 'request', 'response']);

const rooms = new Map();
const app = express();
app.disable('x-powered-by');

// M0 development CORS: reflect the caller. Tighten this to a known origin
// list before exposing the server publicly.
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Owner-Token, Authorization');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});
// The encrypted personal library can be much larger than one room envelope, so
// that route parses its own body with a bigger limit.
app.use((req, res, next) => {
  if (req.path === '/api/me/library') return next();
  return express.json({ limit: '128kb' })(req, res, next);
});

function newRoomId() {
  for (;;) {
    const bytes = randomBytes(6);
    let id = '';
    for (let i = 0; i < 6; i += 1) {
      id += ROOM_ID_ALPHABET[bytes[i] % ROOM_ID_ALPHABET.length];
    }
    if (!rooms.has(id)) return id;
  }
}

function createRoom({ visibility = 'private', mode = '', name = '', ownerUserId = '' } = {}) {
  const resolvedMode = mode === 'solo' ? 'solo' : (mode === 'public' || visibility === 'public') ? 'public' : 'shared';
  const isPublic = resolvedMode === 'public';
  const room = {
    id: newRoomId(),
    token: randomBytes(32).toString('base64url'),
    ownerToken: randomBytes(32).toString('base64url'),
    ownerUserId,
    memberUserIds: new Set(ownerUserId ? [ownerUserId] : []),
    mode: resolvedMode,
    visibility: isPublic ? 'public' : 'private',
    name: isPublic ? cleanRoomName(name) || '未命名放映' : '',
    createdAt: Date.now(),
    lastActive: Date.now(),
    seq: 0,
    envelopes: [],
    signals: new Map(),
    participants: new Map(),
    agents: new Set(),
    agentTokens: new Set(),
    computerKey: null,
    computerKeyId: '',
  };
  rooms.set(room.id, room);
  return room;
}

function viewerCount(room) {
  let count = 0;
  for (const participant of room.participants.values()) {
    if (!participant.isComputer) count += 1;
  }
  return count;
}

// Public metadata is the only thing the server stores about a room's meaning.
// Envelopes stay opaque, and private room names are never stored or listed.
function cleanRoomName(value) {
  return String(value || '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 40);
}

function publicRoomSummary(room) {
  return {
    roomId: room.id,
    name: room.name,
    mode: room.mode,
    participants: viewerCount(room),
    capacity: ROOM_CAPACITY,
    agentConnected: room.agents.size > 0,
    createdAt: room.createdAt,
    lastActive: room.lastActive,
  };
}

function participantsOf(room) {
  return [...room.participants.values()].map(({ socketId, ...participant }) => participant);
}

function ownerMatches(room, token) {
  const supplied = Buffer.from(String(token || ''));
  const expected = Buffer.from(room.ownerToken);
  if (supplied.length !== expected.length) return false;
  return timingSafeEqual(supplied, expected);
}

function ownerTokenFrom(req) {
  const header = req.get('x-owner-token');
  return typeof header === 'string' ? header : '';
}

// Accounts are optional on public endpoints and required where a room needs an
// owner or a resolver. The token is an opaque bearer credential.
function sessionUser(req) {
  const header = req.get('authorization');
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) return null;
  return userForToken(header.slice('Bearer '.length).trim());
}

function canManageRoom(room, req) {
  if (ownerMatches(room, ownerTokenFrom(req))) return true;
  const user = sessionUser(req);
  return Boolean(user && room.ownerUserId && room.ownerUserId === user.id);
}

// Admin routes answer 401/403 themselves and return null so callers can bail
// out with a bare `if (!requireAdmin(req, res)) return;`.
function requireAdmin(req, res) {
  const user = sessionUser(req);
  if (!user) {
    res.status(401).json({ error: 'auth_required' });
    return null;
  }
  if (!user.isAdmin) {
    res.status(403).json({ error: 'admin_only' });
    return null;
  }
  return user;
}

const ROOM_IDLE_MS = 30 * 60_000;
const WRAPPED_KEY_MAX_BYTES = 4096;
const COMPUTER_KEY_ID = /^[A-Za-z0-9_-]{16,44}$/;

function isRoomLive(room) {
  return Date.now() - room.lastActive <= ROOM_IDLE_MS;
}

function cleanComputerPublicKey(input) {
  if (!input || input.kty !== 'EC' || input.crv !== 'P-256') return null;
  const x = typeof input.x === 'string' ? input.x : '';
  const y = typeof input.y === 'string' ? input.y : '';
  if (!B64URL.test(x) || !B64URL.test(y)) return null;
  if (Buffer.from(x, 'base64url').length !== 32) return null;
  if (Buffer.from(y, 'base64url').length !== 32) return null;
  return { kty: 'EC', crv: 'P-256', x, y };
}

// Rebuild the wrapper so unknown fields never reach storage or the extension.
function cleanWrappedRoomKey(input) {
  if (!input || typeof input !== 'object' || input.v !== 1) return null;
  if (typeof input.keyId !== 'string' || !COMPUTER_KEY_ID.test(input.keyId)) return null;
  const epk = cleanComputerPublicKey(input.epk);
  if (!epk) return null;
  const nonce = typeof input.nonce === 'string' ? input.nonce : '';
  const ciphertext = typeof input.ciphertext === 'string' ? input.ciphertext : '';
  if (!B64URL.test(nonce) || Buffer.from(nonce, 'base64url').length !== 12) return null;
  if (!B64URL.test(ciphertext) || Buffer.from(ciphertext, 'base64url').length !== 48) return null;
  const wrapped = { v: 1, keyId: input.keyId, epk, nonce, ciphertext };
  if (Buffer.byteLength(JSON.stringify(wrapped)) > WRAPPED_KEY_MAX_BYTES) return null;
  return wrapped;
}

function closeRoom(room, reason = 'owner_closed') {
  // Tell everyone before the seat list and room record disappear. The small
  // delay lets Socket.IO flush the event before its sockets are dropped.
  io.to(room.id).emit('room:closed', { roomId: room.id, reason });
  const agentMessage = JSON.stringify({
    type: 'agent:room_closed',
    roomId: room.id,
    reason,
  });
  for (const agent of room.agents) {
    try {
      agent.send(agentMessage);
    } catch {
      // The close below still ends the connection.
    }
  }
  room.participants.clear();
  room.agentTokens.clear();
  rooms.delete(room.id);
  setTimeout(() => {
    io.in(room.id).disconnectSockets(true);
    for (const agent of room.agents) {
      try {
        agent.close(4004, 'room_closed');
      } catch {
        // Already closed.
      }
    }
  }, 100).unref?.();
}

function validateEnvelope(input, roomId, signal = false) {
  if (!input || typeof input !== 'object' || (!signal && input.channel === 'signal')) return null;
  if (input.v !== 1 || input.roomId !== roomId) return null;
  if (!isValidClientId(input.senderId)) return null;
  if (!Number.isInteger(input.clientSeq) || input.clientSeq < 0) return null;
  if (typeof input.nonce !== 'string' || input.nonce.length < 8 || input.nonce.length > 64) return null;
  if (typeof input.ciphertext !== 'string' || input.ciphertext.length < 16) return null;
  if (input.ciphertext.length > MAX_CIPHERTEXT_CHARS) return null;
  if (!B64URL.test(input.nonce) || !B64URL.test(input.ciphertext)) return null;

  // Rebuild the object so extra fields never reach another client.
  return {
    v: 1,
    roomId,
    senderId: input.senderId,
    clientSeq: input.clientSeq,
    nonce: input.nonce,
    ciphertext: input.ciphertext,
  };
}

function clearParticipantSignals(room, clientId) {
  for (const [key, signal] of room.signals) {
    if (signal.senderId === clientId) room.signals.delete(key);
  }
}

function signalsOf(room) {
  const now = Date.now();
  // Keep expired sequence watermarks until the participant leaves so replay
  // cannot revive a signal after its TTL.
  return [...room.signals.values()].filter(signal => signal.expiresAt > now);
}

function appendEnvelope(room, envelope) {
  const stored = {
    ...envelope,
    seq: room.seq + 1,
    serverTime: Date.now(),
  };
  room.seq = stored.seq;
  room.envelopes.push(stored);
  if (room.envelopes.length > ENVELOPE_LOG_LIMIT) {
    room.envelopes.splice(0, room.envelopes.length - ENVELOPE_LOG_LIMIT);
  }
  room.lastActive = Date.now();
  return stored;
}

function agentPayload(envelope) {
  return JSON.stringify({ type: 'agent:msg', envelope });
}

function fanout(room, envelope, fromAgent) {
  io.to(room.id).emit('room:msg', envelope);
  const payload = agentPayload(envelope);
  for (const agent of room.agents) {
    if (agent !== fromAgent && agent.readyState === 1) agent.send(payload);
  }
}

app.get('/api/health', (req, res) => {
  res.json({ ok: true, rooms: rooms.size, uptime: process.uptime() });
});

app.get('/api/config', (req, res) => {
  res.json({
    capacity: ROOM_CAPACITY,
    maxEnvelopeBytes: MAX_ENVELOPE_BYTES,
    envelopeLogLimit: ENVELOPE_LOG_LIMIT,
    agentPort: AGENT_PORT,
  });
});

app.post('/api/auth/login', (req, res) => {
  const result = loginUser(req.body?.username);
  if (result.error) {
    return res.status(result.error === 'bad_username' ? 400 : 404).json({ error: result.error });
  }
  return res.json(result);
});

// Fixed admin entry. The web client's desktop login screen defaults to it; it
// signs in as the reserved computer account, which is also the resolver.
app.post('/api/auth/admin-login', (req, res) => {
  if (req.body?.username !== 'admin' || req.body?.password !== 'admin') {
    return res.status(401).json({ error: 'bad_credentials' });
  }
  return res.json(loginAdmin());
});

app.get('/api/auth/me', (req, res) => {
  const user = sessionUser(req);
  if (!user) return res.status(401).json({ error: 'auth_required' });
  return res.json({ user: publicUser(user) });
});

// Account-wide personal library. Payloads arrive already encrypted by the
// browser and are stored as opaque records keyed by account and kind.
app.get('/api/me/library', (req, res) => {
  const user = sessionUser(req);
  if (!user) return res.status(401).json({ error: 'auth_required' });
  return res.json({ items: listLibrary(user.id) });
});

app.put('/api/me/library', express.json({ limit: LIBRARY_BODY_MAX_BYTES }), (req, res) => {
  const user = sessionUser(req);
  if (!user) return res.status(401).json({ error: 'auth_required' });
  const result = saveLibrary(user.id, String(req.body?.kind || ''), req.body?.payload);
  if (result.error) return res.status(400).json({ error: result.error });
  return res.json(result);
});

app.get('/api/me/rooms', (req, res) => {
  const user = sessionUser(req);
  if (!user) return res.status(401).json({ error: 'auth_required' });
  const list = [...rooms.values()]
    .filter(room => isRoomLive(room) && (room.ownerUserId === user.id || room.memberUserIds.has(user.id)))
    .map(room => ({
      roomId: room.id,
      mode: room.mode,
      visibility: room.visibility,
      name: room.name,
      ownerUserId: room.ownerUserId,
      isOwner: room.ownerUserId === user.id,
      createdAt: room.createdAt,
      lastActive: room.lastActive,
      participants: viewerCount(room),
      capacity: ROOM_CAPACITY,
      agentConnected: room.agents.size > 0,
    }))
    .sort((a, b) => b.lastActive - a.lastActive)
    .slice(0, 100);
  return res.json({ rooms: list });
});

// The computer resolver publishes one long-lived ECDH key. Room owners wrap
// their room key to it; the server only stores and relays the wrapper.
app.get('/api/computer/key', (req, res) => {
  res.json(computerKeyInfo());
});

app.post('/api/computer/key', (req, res) => {
  const user = sessionUser(req);
  if (!user || !user.isComputer) {
    return res.status(403).json({ error: 'computer_only' });
  }
  const publicKey = cleanComputerPublicKey(req.body?.publicKey);
  if (!publicKey) return res.status(400).json({ error: 'bad_public_key' });
  const keyId = setComputerPublicKey(publicKey);
  return res.json({ keyId, publicKey });
});

// Settings belong to the computer account, not to one browser. Every paired
// computer endpoint reads and writes the same normalized object.
app.get('/api/computer/settings', (req, res) => {
  const user = sessionUser(req);
  if (!user || !user.isComputer) {
    return res.status(403).json({ error: 'computer_only' });
  }
  return res.json({ settings: getComputerSettings() });
});

app.put('/api/computer/settings', (req, res) => {
  const user = sessionUser(req);
  if (!user || !user.isComputer) {
    return res.status(403).json({ error: 'computer_only' });
  }
  const input = req.body?.settings && typeof req.body.settings === 'object'
    ? req.body.settings
    : req.body;
  return res.json({ settings: setComputerSettings(input) });
});

// Also the computer heartbeat. Liveness is inferred from this call, so the
// dashboard can show whether the extension is actually running.
app.get('/api/computer/rooms', (req, res) => {
  const user = sessionUser(req);
  if (!user || !user.isComputer) {
    return res.status(403).json({ error: 'computer_only' });
  }
  const settings = getComputerSettings();
  const keyId = user.publicKeyId || '';
  if (!keyId) return res.json({ keyId, settings, rooms: [] });
  touchComputer();
  const list = [];
  for (const room of rooms.values()) {
    if (!room.computerKey || room.computerKeyId !== keyId) continue;
    if (!isRoomLive(room)) continue;
    list.push({
      roomId: room.id,
      mode: room.mode,
      participants: viewerCount(room),
      capacity: ROOM_CAPACITY,
      agentConnected: room.agents.size > 0,
      wrappedKey: JSON.parse(room.computerKey),
      createdAt: room.createdAt,
      lastActive: room.lastActive,
      idleExpiresAt: room.lastActive + ROOM_IDLE_MS,
    });
  }
  list.sort((a, b) => b.lastActive - a.lastActive);
  return res.json({ keyId, settings, rooms: list });
});

// Admin console on the computer account's home: the user roster and every live
// room. Room payloads stay ciphertext; this only exposes metadata.
app.get('/api/admin/users', (req, res) => {
  if (!requireAdmin(req, res)) return;
  res.json({ users: listManagedUsers() });
});

app.post('/api/admin/users', (req, res) => {
  if (!requireAdmin(req, res)) return;
  const result = createManagedUser(req.body?.username);
  if (result.error) {
    return res.status(result.error === 'username_taken' ? 409 : 400).json({ error: result.error });
  }
  return res.status(201).json(result);
});

app.delete('/api/admin/users/:id', (req, res) => {
  if (!requireAdmin(req, res)) return;
  const result = deleteManagedUser(req.params.id);
  if (result.error === 'computer_account') {
    return res.status(403).json({ error: result.error });
  }
  if (result.error) return res.status(404).json({ error: result.error });
  for (const room of [...rooms.values()]) {
    if (room.ownerUserId === result.user.id) closeRoom(room, 'expired_or_deleted');
  }
  return res.json({ ok: true, userId: result.user.id, username: result.user.username });
});

app.get('/api/admin/rooms', (req, res) => {
  if (!requireAdmin(req, res)) return;
  const list = [];
  for (const room of rooms.values()) {
    if (!isRoomLive(room)) continue;
    const owner = room.ownerUserId ? userById(room.ownerUserId) : null;
    list.push({
      roomId: room.id,
      mode: room.mode,
      visibility: room.visibility,
      name: room.name,
      ownerUserId: room.ownerUserId,
      ownerName: owner?.displayName || '',
      participants: viewerCount(room),
      capacity: ROOM_CAPACITY,
      agentConnected: room.agents.size > 0,
      createdAt: room.createdAt,
      lastActive: room.lastActive,
    });
  }
  list.sort((a, b) => b.lastActive - a.lastActive);
  res.json({ rooms: list });
});

app.delete('/api/admin/rooms/:roomId', (req, res) => {
  if (!requireAdmin(req, res)) return;
  const room = rooms.get(String(req.params.roomId || '').toUpperCase());
  if (!room) return res.status(404).json({ error: 'room_not_found' });
  closeRoom(room, 'expired_or_deleted');
  return res.json({ ok: true, roomId: room.id, mode: room.mode });
});

app.post('/api/rooms', (req, res) => {
  const user = sessionUser(req);
  if (!user) return res.status(401).json({ error: 'auth_required' });
  const mode = req.body?.mode === 'solo'
    ? 'solo'
    : (req.body?.mode === 'public' || req.body?.visibility === 'public') ? 'public' : 'shared';
  const room = createRoom({ mode, name: req.body?.name, ownerUserId: user.id });
  res.status(201).json({
    roomId: room.id,
    roomToken: room.token,
    ownerToken: room.ownerToken,
    capacity: ROOM_CAPACITY,
    mode: room.mode,
    visibility: room.visibility,
    name: room.name,
  });
});

// Listed public rooms only. This is room metadata, never messages or video
// URLs; the envelopes remain ciphertext. Defined before /api/rooms/:id so
// "public" is not read as a room ID.
app.get('/api/rooms/public', (req, res) => {
  const list = [];
  for (const room of rooms.values()) {
    if (room.visibility !== 'public') continue;
    if (!isRoomLive(room)) continue;
    list.push(publicRoomSummary(room));
  }
  list.sort((a, b) => b.participants - a.participants || b.lastActive - a.lastActive);
  res.json({ rooms: list.slice(0, 50) });
});

app.get('/api/rooms/:id', (req, res) => {
  const room = rooms.get(String(req.params.id || '').toUpperCase());
  if (!room) return res.status(404).json({ error: 'room_not_found' });
  return res.json({
    roomId: room.id,
    participants: participantsOf(room),
    capacity: ROOM_CAPACITY,
    agentConnected: room.agents.size > 0,
    createdAt: room.createdAt,
    mode: room.mode,
    visibility: room.visibility,
    name: room.name,
    ownerUserId: room.ownerUserId,
    computerKeyId: room.computerKeyId || '',
  });
});

app.patch('/api/rooms/:id', (req, res) => {
  const room = rooms.get(String(req.params.id || '').toUpperCase());
  if (!room) return res.status(404).json({ error: 'room_not_found' });
  if (!canManageRoom(room, req)) {
    return res.status(403).json({ error: 'forbidden' });
  }
  if (room.visibility !== 'public') {
    return res.status(400).json({ error: 'name_only_for_public' });
  }
  const name = cleanRoomName(req.body?.name);
  if (!name) return res.status(400).json({ error: 'empty_name' });
  room.name = name;
  room.lastActive = Date.now();
  return res.json({
    roomId: room.id,
    name: room.name,
    visibility: room.visibility,
  });
});

app.delete('/api/rooms/:id', (req, res) => {
  const room = rooms.get(String(req.params.id || '').toUpperCase());
  if (!room) return res.status(404).json({ error: 'room_not_found' });
  if (!canManageRoom(room, req)) {
    return res.status(403).json({ error: 'forbidden' });
  }
  closeRoom(room);
  return res.json({ ok: true, roomId: room.id });
});

// Room owner (or the owner account) hands the computer a wrapped room key.
app.put('/api/rooms/:id/computer-key', (req, res) => {
  const room = rooms.get(String(req.params.id || '').toUpperCase());
  if (!room) return res.status(404).json({ error: 'room_not_found' });
  if (!canManageRoom(room, req)) {
    return res.status(403).json({ error: 'forbidden' });
  }
  const wrapped = cleanWrappedRoomKey(req.body?.wrappedKey);
  if (!wrapped) return res.status(400).json({ error: 'bad_computer_key' });
  const computer = computerUser();
  if (!computer.publicKeyId) {
    return res.status(409).json({ error: 'computer_key_missing' });
  }
  if (wrapped.keyId !== computer.publicKeyId) {
    return res.status(409).json({
      error: 'computer_key_changed',
      keyId: computer.publicKeyId,
    });
  }
  room.computerKey = JSON.stringify(wrapped);
  room.computerKeyId = wrapped.keyId;
  room.lastActive = Date.now();
  return res.json({ ok: true, roomId: room.id, keyId: wrapped.keyId });
});

// The extension exchanges the computer account for a normal per-room agent
// token after it has unwrapped that room's key locally.
app.post('/api/rooms/:id/computer-join', (req, res) => {
  const user = sessionUser(req);
  if (!user || !user.isComputer) {
    return res.status(403).json({ error: 'computer_only' });
  }
  const room = rooms.get(String(req.params.id || '').toUpperCase());
  if (!room) return res.status(404).json({ error: 'room_not_found' });
  if (!user.publicKeyId || !room.computerKey || room.computerKeyId !== user.publicKeyId) {
    return res.status(409).json({ error: 'computer_key_missing' });
  }
  touchComputer();
  if (room.agentTokens.size >= 20) {
    room.agentTokens.delete(room.agentTokens.values().next().value);
  }
  const token = randomBytes(24).toString('base64url');
  room.agentTokens.add(token);
  room.lastActive = Date.now();
  return res.json({ ok: true, roomId: room.id, token, mode: room.mode });
});

// Optional production build. In development Vite serves the web app.
const webDist = path.resolve(__dirname, '../../web/dist');
if (fs.existsSync(webDist)) {
  app.use(express.static(webDist));
  app.use((req, res, next) => {
    if (req.method !== 'GET') return next();
    if (req.path.startsWith('/api') || req.path.startsWith('/socket.io')) return next();
    return res.sendFile(path.join(webDist, 'index.html'));
  });
}

const server = http.createServer(app);
const io = new SocketServer(server, {
  cors: { origin: true },
  maxHttpBufferSize: 1_000_000,
});

io.on('connection', (socket) => {
  socket.on('room:join', (payload, ack) => {
    const reply = typeof ack === 'function' ? ack : () => {};
    const roomId = String(payload?.roomId || '').toUpperCase();
    const room = rooms.get(roomId);
    if (!room) return reply({ ok: false, error: 'room_not_found' });
    if (!isValidClientId(payload?.clientId)) return reply({ ok: false, error: 'bad_client' });
    const user = userForToken(payload?.sessionToken);
    if (!user) return reply({ ok: false, error: 'auth_required' });

    const clientId = payload.clientId;
    // A solo room is one person plus the resolver. The owner's own devices may
    // all connect; any other viewer account is refused.
    if (room.mode === 'solo' && !user.isComputer && user.id !== room.ownerUserId) {
      return reply({ ok: false, error: 'room_private' });
    }
    const existing = room.participants.get(clientId);
    // The computer account is a resolver, not a viewer seat.
    if (!existing && !user.isComputer && viewerCount(room) >= ROOM_CAPACITY) {
      return reply({ ok: false, error: 'room_full' });
    }

    // A refreshed tab with the same client id takes over the seat.
    if (existing && existing.socketId !== socket.id) {
      const old = io.sockets.sockets.get(existing.socketId);
      if (old) old.disconnect(true);
    }

    // A socket can switch rooms; do not leave its previous signal identity live.
    const previous = rooms.get(socket.data.roomId);
    if (previous && previous.participants.get(socket.data.clientId)?.socketId === socket.id) {
      previous.participants.delete(socket.data.clientId);
      clearParticipantSignals(previous, socket.data.clientId);
      socket.leave(previous.id);
      io.to(previous.id).emit('presence:update', participantsOf(previous));
    }
    clearParticipantSignals(room, clientId);
    const participant = {
      clientId,
      sessionId: String(payload.sessionId || '').slice(0, 64),
      userId: user.id,
      username: user.username,
      name: user.displayName,
      isComputer: user.isComputer,
      joinedAt: Date.now(),
      socketId: socket.id,
    };
    room.participants.set(clientId, participant);
    room.memberUserIds.add(user.id);
    socket.data.roomId = room.id;
    socket.data.clientId = clientId;
    socket.data.sessionId = participant.sessionId;
    socket.join(room.id);
    room.lastActive = Date.now();

    socket.emit('room:snapshot', {
      roomId: room.id,
      envelopes: room.envelopes,
      signalSupported: true,
      signals: signalsOf(room),
      participants: participantsOf(room),
      capacity: ROOM_CAPACITY,
      mode: room.mode,
      ownerUserId: room.ownerUserId,
      agentConnected: room.agents.size > 0,
      serverTime: Date.now(),
    });
    io.to(room.id).emit('presence:update', participantsOf(room));
    return reply({ ok: true });
  });

  socket.on('room:signal', (payload, ack) => {
    const reply = typeof ack === 'function' ? ack : () => {};
    const room = rooms.get(socket.data.roomId);
    const participant = room?.participants.get(socket.data.clientId);
    if (!room || !isRoomLive(room) || participant?.socketId !== socket.id
      || participant.sessionId !== socket.data.sessionId) return reply({ ok: false, error: 'not_in_room' });
    const envelope = validateEnvelope(payload, room.id, true);
    if (!envelope || payload.channel !== 'signal' || !SIGNAL_SLOTS.has(payload.slot)
      || typeof payload.sessionId !== 'string' || !payload.sessionId || payload.sessionId !== socket.data.sessionId
      || payload.senderId !== socket.data.clientId || !Number.isSafeInteger(payload.clientSeq)
      || (payload.slot !== 'response' && payload.ciphertext.length > SIGNAL_SMALL_MAX_CHARS)) {
      return reply({ ok: false, error: 'bad_signal' });
    }
    const key = `${socket.id}:${payload.slot}`;
    const previous = room.signals.get(key);
    if (previous && payload.clientSeq <= previous.clientSeq) return reply({ ok: true });
    const now = Date.now();
    if (previous && now - previous.serverTime < SIGNAL_INTERVAL_MS) return reply({ ok: false, error: 'signal_rate_limited' });
    const stored = { ...envelope, channel: 'signal', slot: payload.slot, sessionId: payload.sessionId,
      serverTime: now, expiresAt: now + SIGNAL_TTL_MS };
    room.signals.set(key, stored);
    io.to(room.id).emit('room:signal', stored);
    return reply({ ok: true });
  });

  socket.on('room:msg', (payload) => {
    const room = socket.data.roomId ? rooms.get(socket.data.roomId) : null;
    if (!room || !room.participants.has(socket.data.clientId)) return;
    const envelope = validateEnvelope(payload, room.id);
    if (!envelope) return;
    const stored = appendEnvelope(room, envelope);
    fanout(room, stored, null);
  });

  socket.on('agent:token:request', (first, second) => {
    const ack = typeof first === 'function'
      ? first
      : (typeof second === 'function' ? second : null);
    if (!ack) return;
    const room = socket.data.roomId ? rooms.get(socket.data.roomId) : null;
    if (!room || !room.participants.has(socket.data.clientId)) {
      return ack({ ok: false, error: 'not_in_room' });
    }
    // Only the preset computer account pairs the extension. A viewer cannot
    // turn the room into a resolver by asking for a token.
    if (!room.participants.get(socket.data.clientId).isComputer) {
      return ack({ ok: false, error: 'computer_only' });
    }
    if (room.agentTokens.size >= 20) {
      room.agentTokens.delete(room.agentTokens.values().next().value);
    }
    const token = randomBytes(24).toString('base64url');
    room.agentTokens.add(token);
    return ack({ ok: true, token });
  });

  socket.on('time:ping', (payload, ack) => {
    if (typeof ack !== 'function') return;
    const room = socket.data.roomId ? rooms.get(socket.data.roomId) : null;
    if (payload?.playing === true && room && room.participants.has(socket.data.clientId)
      && Date.now() - room.lastActive >= 60_000) room.lastActive = Date.now();
    ack({ t0: Number(payload?.t0) || Date.now(), tServer: Date.now() });
  });

  socket.on('disconnect', () => {
    const room = socket.data.roomId ? rooms.get(socket.data.roomId) : null;
    if (!room) return;
    const participant = room.participants.get(socket.data.clientId);
    if (participant && participant.socketId === socket.id) {
      room.participants.delete(socket.data.clientId);
      clearParticipantSignals(room, socket.data.clientId);
      io.to(room.id).emit('presence:update', participantsOf(room));
    }
    if (viewerCount(room) === 0) room.lastActive = Date.now();
  });
});

// The MV3 service worker uses a native WebSocket instead of bundling
// socket.io-client. Keep that channel on its own port so it cannot collide
// with Socket.IO's HTTP upgrade handling.
const agentServer = http.createServer((req, res) => {
  res.writeHead(426, { 'Content-Type': 'text/plain' });
  res.end('WebSocket upgrade required\n');
});
const wss = new WebSocketServer({ server: agentServer, path: '/agent' });

wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.roomId = null;

  ws.on('pong', () => {
    ws.isAlive = true;
  });

  ws.on('message', (raw) => {
    if (raw.length > MAX_CIPHERTEXT_CHARS + 4096) return;
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }

    if (msg.type === 'agent:hello') {
      if (ws.roomId) return;
      const room = rooms.get(String(msg.roomId || '').toUpperCase());
      if (!room) {
        ws.close(4004, 'room_not_found');
        return;
      }
      const token = String(msg.roomToken || '');
      if (token !== room.token && !room.agentTokens.has(token)) {
        ws.close(4003, 'bad_token');
        return;
      }
      if (room.agents.size >= 3) {
        ws.close(4005, 'agent_limit');
        return;
      }
      ws.roomId = room.id;
      room.agents.add(ws);
      room.lastActive = Date.now();
      ws.send(JSON.stringify({ type: 'agent:snapshot', envelopes: room.envelopes }));
      io.to(room.id).emit('agent:status', { connected: true });
      console.log(`[agent] connected room=${room.id} agents=${room.agents.size}`);
      return;
    }

    if (!ws.roomId) return;
    const room = rooms.get(ws.roomId);
    if (!room) return;

    if (msg.type === 'agent:ping') {
      ws.send(JSON.stringify({ type: 'agent:pong' }));
      return;
    }

    if (msg.type !== 'agent:msg') return;
    const envelope = validateEnvelope(msg.envelope, room.id);
    if (!envelope) return;
    const stored = appendEnvelope(room, envelope);
    fanout(room, stored, ws);
  });

  ws.on('close', () => {
    if (!ws.roomId) return;
    const room = rooms.get(ws.roomId);
    if (!room) return;
    room.agents.delete(ws);
    room.lastActive = Date.now();
    if (room.agents.size === 0) {
      io.to(room.id).emit('agent:status', { connected: false });
    }
    console.log(`[agent] disconnected room=${room.id} agents=${room.agents.size}`);
  });

  ws.on('error', () => {});
});

const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.isAlive === false) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    try {
      ws.ping();
    } catch {
      // The close handler cleans up.
    }
  }
}, 30_000);
heartbeat.unref?.();

const roomSweep = setInterval(() => {
  const now = Date.now();
  for (const room of rooms.values()) {
    if (now - room.lastActive > ROOM_IDLE_MS) closeRoom(room, 'idle_timeout');
  }
}, 30_000);
roomSweep.unref?.();

server.listen(PORT, '0.0.0.0', () => {
  console.log(`[wt] HTTP/Socket.IO on http://0.0.0.0:${PORT}`);
});
agentServer.listen(AGENT_PORT, '0.0.0.0', () => {
  console.log(`[wt] agent WebSocket on ws://0.0.0.0:${AGENT_PORT}/agent`);
});

function shutdown() {
  io.close();
  wss.close();
  agentServer.close();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 3000).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
