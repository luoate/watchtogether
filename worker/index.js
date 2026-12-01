import { ROOM_CAPACITY, ROOM_ID_ALPHABET, ENVELOPE_LOG_LIMIT, MAX_ENVELOPE_BYTES, cleanName, isValidClientId,
  COMPUTER_DISPLAY_NAME, COMPUTER_USER_ID, COMPUTER_USERNAME, cleanUsername, isComputerUsername, isValidUsername,
} from '../packages/shared/src/protocol.js';
import { LIBRARY_BODY_MAX_BYTES, cleanLibraryPayload, isLibraryKind } from '../packages/shared/src/library.js';
import {
  COMPUTER_SETTINGS_MAX_BYTES,
  normalizeAgentSettings,
  parseStoredAgentSettings,
  serializeAgentSettings,
} from '../packages/shared/src/agent-settings.js';

const LEASE_MS = 90_000;
const SIGNAL_TTL_MS = 10_000;
const SIGNAL_INTERVAL_MS = 250;
const SIGNAL_SMALL_MAX_CHARS = 16_384;
const SIGNAL_SLOTS = new Set(['status', 'request', 'response']);
const ROOM_IDLE_MS = 30 * 60_000;
const ROOM_PRUNE_INTERVAL_MS = 60_000;
const COMPUTER_ONLINE_MS = 60_000;
const WRAPPED_KEY_MAX_BYTES = 4096;
const COMPUTER_KEY_ID = /^[A-Za-z0-9_-]{16,44}$/;
const json = (data, status = 200) => Response.json(data, { status, headers: { 'Cache-Control': 'no-store' } });
const fail = (error, status = 400) => { throw Object.assign(new Error(error), { status }); };
const b64url = bytes => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const random = (size = 32) => b64url(crypto.getRandomValues(new Uint8Array(size)));
async function hash(value) {
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))), b => b.toString(16).padStart(2, '0')).join('');
}
// Must match computerKeyId() in @wt/shared and the Node server.
async function computerKeyId(publicKey) {
  const digest = await crypto.subtle.digest('SHA-256',
    new TextEncoder().encode(`P-256|${publicKey.x}|${publicKey.y}`));
  return b64url(new Uint8Array(digest)).slice(0, 22);
}
const cleanRoomName = value => String(value || '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 40);
const B64URL = /^[A-Za-z0-9_-]+$/;
const SIGNAL_CLEANUP_INTERVAL_MS = 30_000;
let lastRoomPruneAt = 0;
// Signal TTL is enforced by the read query, so these cleanup writes only
// reclaim storage. Throttling them per room keeps the 1s poll read-mostly.
const signalCleanupAt = new Map();

function b64urlLength(value) {
  if (typeof value !== 'string' || !value || !B64URL.test(value)) return -1;
  const padded = value.replace(/-/g, '+').replace(/_/g, '/');
  return atob(padded + '='.repeat((4 - (padded.length % 4)) % 4)).length;
}

function cleanComputerPublicKey(input) {
  if (!input || input.kty !== 'EC' || input.crv !== 'P-256') return null;
  const x = typeof input.x === 'string' ? input.x : '';
  const y = typeof input.y === 'string' ? input.y : '';
  if (b64urlLength(x) !== 32 || b64urlLength(y) !== 32) return null;
  return { kty: 'EC', crv: 'P-256', x, y };
}

function cleanWrappedRoomKey(input) {
  if (!input || typeof input !== 'object' || input.v !== 1) return null;
  if (typeof input.keyId !== 'string' || !COMPUTER_KEY_ID.test(input.keyId)) return null;
  const epk = cleanComputerPublicKey(input.epk);
  if (!epk) return null;
  if (b64urlLength(input.nonce) !== 12) return null;
  if (b64urlLength(input.ciphertext) !== 48) return null;
  const wrapped = { v: 1, keyId: input.keyId, epk, nonce: input.nonce, ciphertext: input.ciphertext };
  if (new TextEncoder().encode(JSON.stringify(wrapped)).length > WRAPPED_KEY_MAX_BYTES) return null;
  return wrapped;
}

const statement = (db, sql, ...args) => db.prepare(sql).bind(...args);
const rows = async (db, sql, ...args) => (await statement(db, sql, ...args).all()).results;
const first = (db, sql, ...args) => statement(db, sql, ...args).first();
const run = (db, sql, ...args) => statement(db, sql, ...args).run();

async function pruneExpiredRooms(db, now = Date.now()) {
  if (now - lastRoomPruneAt < ROOM_PRUNE_INTERVAL_MS) return;
  lastRoomPruneAt = now;
  await db.batch([
    statement(db, 'DELETE FROM rooms WHERE id IN (SELECT id FROM rooms WHERE last_active < ? LIMIT 50)', now - ROOM_IDLE_MS),
    statement(db, 'DELETE FROM solo_requests WHERE expires_at <= ?', now),
    statement(db, 'DELETE FROM watch_invitations WHERE expires_at <= ? AND NOT EXISTS(SELECT 1 FROM rooms WHERE id = room_id AND rooms.owner_hash = watch_invitations.owner_hash)', now),
  ]);
}

async function body(request, maxBytes = 128 * 1024) {
  if (Number(request.headers.get('content-length')) > maxBytes) fail('body_too_large', 413);
  // Bound streamed bodies as well as requests with Content-Length.
  let length = 0;
  const chunks = [];
  if (request.body) {
    const reader = request.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.length;
      if (length > maxBytes) { await reader.cancel(); fail('body_too_large', 413); }
      chunks.push(value);
    }
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  try { return JSON.parse(new TextDecoder().decode(bytes) || '{}'); } catch { fail('invalid_json'); }
}

// Mirrors sealLibrary() in apps/web/src/library-sync.js. The Worker never
// inspects the ciphertext; shared validation only enforces the envelope shape.

export function validateEnvelope(input, roomId, senderId, signal = false) {
  if (!input || (!signal && input.channel === 'signal') || input.v !== 1 || input.roomId !== roomId || input.senderId !== senderId || !isValidClientId(senderId)
    || !Number.isSafeInteger(input.clientSeq) || input.clientSeq < 0
    || typeof input.nonce !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(input.nonce)
    || typeof input.ciphertext !== 'string' || input.ciphertext.length < 16
    || input.ciphertext.length > Math.ceil(MAX_ENVELOPE_BYTES * 1.4) + 128
    || !/^[A-Za-z0-9_-]+$/.test(input.ciphertext)) fail('bad_envelope');
  return input;
}

async function roomFor(db, id) {
  const room = await first(db, 'SELECT * FROM rooms WHERE id = ? AND last_active > ?', id, Date.now() - ROOM_IDLE_MS);
  if (!room) fail('room_not_found', 404);
  return room;
}

async function sessionFor(db, request, roomId) {
  const token = (request.headers.get('authorization') || '').replace(/^Bearer /, '');
  if (!token || token.length > 100) fail('unauthorized', 401);
  const session = await first(db, 'SELECT * FROM sessions WHERE token_hash = ? AND room_id = ? AND last_seen > ?', await hash(token), roomId, Date.now() - LEASE_MS);
  if (!session) fail('session_expired', 401);
  return session;
}

// Regular accounts are provisioned by the computer administrator. The fixed
// admin/admin entry maps to the reserved computer account.
const ACCOUNT_COLUMNS = 'u.id, u.username, u.display_name AS displayName, u.is_computer AS isComputer, u.public_key AS publicKey, u.public_key_id AS publicKeyId, u.computer_seen_at AS computerSeenAt, u.computer_settings AS computerSettings';
const settingsFor = row => parseStoredAgentSettings(row?.computerSettings);
const accountJson = row => ({
  id: row.id,
  username: row.username,
  displayName: row.displayName,
  isComputer: Boolean(row.isComputer),
  isAdmin: Boolean(row.isAdmin),
});

async function userForAccountToken(db, value) {
  const token = String(value || '');
  if (!token || token.length > 100) return null;
  return first(db,
    `SELECT ${ACCOUNT_COLUMNS}, t.is_admin AS isAdmin FROM account_tokens t JOIN users u ON u.id = t.user_id WHERE t.token_hash = ?`,
    await hash(token));
}

async function accountFor(db, request) {
  const header = (request.headers.get('authorization') || '').replace(/^Bearer /, '');
  return userForAccountToken(db, header);
}

async function requireAccount(db, request) {
  const user = await accountFor(db, request);
  if (!user) fail('auth_required', 401);
  return user;
}

async function requireAdmin(db, request) {
  const user = await requireAccount(db, request);
  if (!user.isAdmin) fail('admin_only', 403);
  return user;
}

async function ensureComputerUser(db, now) {
  await run(db, 'INSERT OR IGNORE INTO users (id, username, username_key, display_name, is_computer, created_at) VALUES (?, ?, ?, ?, 1, ?)',
    COMPUTER_USER_ID, COMPUTER_USERNAME, COMPUTER_USERNAME, COMPUTER_DISPLAY_NAME, now);
  return first(db, `SELECT ${ACCOUNT_COLUMNS} FROM users u WHERE u.id = ?`, COMPUTER_USER_ID);
}

async function computerRow(db) {
  return first(db, 'SELECT public_key AS publicKey, public_key_id AS publicKeyId, computer_seen_at AS computerSeenAt, solo_seen_at AS soloSeenAt FROM users WHERE id = ?', COMPUTER_USER_ID);
}

async function roomOwnerAllowed(db, request, room) {
  if (await hash(request.headers.get('x-owner-token') || '') === room.owner_hash) return true;
  const user = await accountFor(db, request);
  return Boolean(user && room.owner_user_id && user.id === room.owner_user_id);
}

const touchComputer = (db, now = Date.now()) => run(
  db, 'UPDATE users SET computer_seen_at = ? WHERE id = ?', now, COMPUTER_USER_ID,
);

function signalCleanupDue(roomId, now) {
  const last = signalCleanupAt.get(roomId) || 0;
  if (now - last < SIGNAL_CLEANUP_INTERVAL_MS) return false;
  if (signalCleanupAt.size > 1000) signalCleanupAt.delete(signalCleanupAt.keys().next().value);
  signalCleanupAt.set(roomId, now);
  return true;
}

async function state(db, room, after = 0) {
  const now = Date.now();
  const cutoff = now - LEASE_MS;
  const batch = [
    // Web participants and agent sessions share one read; the split is cheap
    // and saves a statement on every poll.
    statement(db, "SELECT kind, client_id AS clientId, session_id AS sessionId, name, user_id AS userId, username, is_computer AS isComputer, joined_at AS joinedAt FROM sessions WHERE room_id = ? AND last_seen > ? ORDER BY joined_at", room.id, cutoff),
    statement(db, 'SELECT seq, sender_id AS senderId, client_seq AS clientSeq, nonce, ciphertext, server_time AS serverTime FROM (SELECT * FROM envelopes WHERE room_id = ? AND seq > ? ORDER BY seq DESC LIMIT ?) ORDER BY seq', room.id, after, ENVELOPE_LOG_LIMIT),
    statement(db, `SELECT s.client_id AS senderId, s.session_id AS sessionId, g.slot, g.client_seq AS clientSeq,
      g.nonce, g.ciphertext, g.server_time AS serverTime, g.expires_at AS expiresAt
      FROM room_signals g JOIN sessions s ON s.token_hash = g.token_hash
      WHERE s.room_id = ? AND s.kind = 'web' AND s.last_seen > ? AND g.expires_at > ?`, room.id, cutoff, now),
  ];
  if (signalCleanupDue(room.id, now)) {
    batch.push(
      statement(db, `UPDATE room_signals SET ciphertext = '', nonce = '' WHERE expires_at <= ? AND ciphertext <> ''
        AND token_hash IN (SELECT token_hash FROM sessions WHERE room_id = ?)`, now, room.id),
      statement(db, `DELETE FROM room_signals WHERE token_hash IN
        (SELECT token_hash FROM sessions WHERE room_id = ? AND last_seen <= ?)`, room.id, cutoff),
    );
  }
  const [sessions, envelopes, signals] = await db.batch(batch);
  const people = [];
  let agents = 0;
  for (const s of sessions.results) {
    if (s.kind === 'agent') { agents += 1; continue; }
    people.push({
      clientId: s.clientId, sessionId: s.sessionId, name: s.name, userId: s.userId,
      username: s.username, isComputer: Boolean(s.isComputer), joinedAt: s.joinedAt,
    });
  }
  return {
    roomId: room.id, mode: room.mode, participants: people, capacity: ROOM_CAPACITY,
    agentConnected: agents > 0, serverTime: Date.now(),
    envelopes: envelopes.results.map(e => ({ v: 1, roomId: room.id, ...e })),
    signalSupported: true,
    signals: signals.results.map(e => ({ v: 1, channel: 'signal', roomId: room.id, ...e })),
  };
}

async function handleInvitation(db, request, token, accept) {
  const user = await requireAccount(db, request);
  const inviteHash = await hash(token);
  const now = Date.now();
  if (!accept && request.method === 'PUT') {
    const { roomId, envelopes, wrappedKey } = await body(request, 1024 * 1024);
    if (!/^[A-Z0-9]{6}$/.test(roomId) || !Array.isArray(envelopes) || envelopes.length > 24) fail('bad_invitation');
    for (const envelope of envelopes) validateEnvelope(envelope, roomId, envelope?.senderId);
    const wrapped = wrappedKey && cleanWrappedRoomKey(wrappedKey);
    if (wrappedKey && !wrapped) fail('bad_computer_key');
    const seed = JSON.stringify(envelopes);
    const key = wrapped ? JSON.stringify(wrapped) : null;
    const expires = now + 24 * 60 * 60_000;
    await db.batch([
      statement(db, 'DELETE FROM watch_invitations WHERE expires_at <= ? AND NOT EXISTS(SELECT 1 FROM rooms WHERE id = room_id AND rooms.owner_hash = watch_invitations.owner_hash)', now),
      statement(db, `INSERT OR IGNORE INTO watch_invitations(invite_hash,room_id,owner_id,owner_hash,seed,wrapped_key,key_id,expires_at)
        SELECT ?,?,?,?,?,?,?,? WHERE NOT EXISTS(SELECT 1 FROM rooms WHERE id = ?)
        AND (SELECT COUNT(*) FROM watch_invitations WHERE owner_id = ? AND accepted_at IS NULL AND expires_at > ?) < 12`,
        inviteHash, roomId, user.id, await hash(random()), seed, key, wrapped?.keyId || null, expires, roomId, user.id, now),
      statement(db, `UPDATE watch_invitations SET seed = ?, wrapped_key = ?, key_id = ?
        WHERE invite_hash = ? AND owner_id = ? AND room_id = ? AND accepted_at IS NULL AND expires_at > ?`,
        seed, key, wrapped?.keyId || null, inviteHash, user.id, roomId, now),
    ]);
    const existing = await first(db, 'SELECT owner_id, room_id FROM watch_invitations WHERE invite_hash = ?', inviteHash);
    if (!existing) {
      const taken = await first(db, 'SELECT id FROM rooms WHERE id = ? UNION SELECT room_id FROM watch_invitations WHERE room_id = ?', roomId, roomId);
      fail(taken ? 'room_id_taken' : 'too_many_invitations', taken ? 409 : 429);
    }
    if (existing.owner_id !== user.id || existing.room_id !== roomId) fail('invitation_conflict', 409);
  } else if (accept && request.method === 'POST') {
    // Install exactly the committed snapshot. A second guest or an owner
    // update racing acceptance observes the same room and the same seed.
    await db.batch([
      statement(db, `INSERT OR IGNORE INTO rooms(id,owner_hash,visibility,name,mode,owner_user_id,created_at,last_active,computer_key,computer_key_id)
        SELECT room_id,owner_hash,'private','','shared',owner_id,?,?,wrapped_key,key_id FROM watch_invitations
        WHERE invite_hash = ? AND owner_id <> ? AND accepted_at IS NULL AND expires_at > ?`, now, now, inviteHash, user.id, now),
      statement(db, `INSERT OR IGNORE INTO envelopes(room_id,sender_id,client_seq,nonce,ciphertext,server_time)
        SELECT i.room_id,json_extract(e.value,'$.senderId'),json_extract(e.value,'$.clientSeq'),json_extract(e.value,'$.nonce'),
          json_extract(e.value,'$.ciphertext'),? FROM watch_invitations i JOIN rooms r ON r.id = i.room_id AND r.owner_hash = i.owner_hash, json_each(i.seed) e
        WHERE i.invite_hash = ? AND i.accepted_at IS NULL AND i.owner_id <> ? AND i.expires_at > ? ORDER BY e.key`, now, inviteHash, user.id, now),
      statement(db, `UPDATE watch_invitations SET accepted_at = ?, seed = '[]', wrapped_key = NULL WHERE invite_hash = ? AND accepted_at IS NULL
        AND owner_id <> ? AND expires_at > ? AND EXISTS(SELECT 1 FROM rooms WHERE id = room_id AND rooms.owner_hash = watch_invitations.owner_hash)`, now, inviteHash, user.id, now),
    ]);
  } else if (accept || request.method !== 'GET') fail('method_not_allowed', 405);

  const row = await first(db, `SELECT i.room_id AS roomId,i.owner_id,i.expires_at AS expiresAt,i.accepted_at,r.last_active
    FROM watch_invitations i LEFT JOIN rooms r ON i.room_id = r.id AND i.owner_hash = r.owner_hash WHERE invite_hash = ?`, inviteHash);
  if (!row || (row.accepted_at ? !row.last_active || row.last_active <= now - ROOM_IDLE_MS : row.expiresAt <= now)) fail('invitation_expired', 410);
  return json({ roomId: row.roomId, isOwner: row.owner_id === user.id, state: row.accepted_at ? 'active' : 'pending', expiresAt: row.expiresAt });
}

async function handleSoloRequest(db, request, id) {
  const user = await requireAccount(db, request);
  const now = Date.now();
  const scope = 'solo-job-' + id;
  if (request.method === 'POST') {
    const input = await body(request);
    const wrapped = cleanWrappedRoomKey(input.wrappedKey);
    if (!wrapped) fail('bad_computer_key');
    const envelope = validateEnvelope(input.request, scope, 'viewer');
    const computer = await computerRow(db);
    if (computer?.publicKeyId !== wrapped.keyId || Number(computer?.soloSeenAt || 0) < now - COMPUTER_ONLINE_MS) fail('solo_resolver_offline', 409);
    const [, added] = await db.batch([
      statement(db, 'DELETE FROM solo_requests WHERE expires_at <= ?', now),
      statement(db, `INSERT OR IGNORE INTO solo_requests(id,user_id,key_id,wrapped_key,request,expires_at)
        SELECT ?,?,?,?,?,? WHERE (SELECT COUNT(*) FROM solo_requests WHERE user_id = ? AND reply IS NULL) < 24 RETURNING id`,
        id, user.id, wrapped.keyId, JSON.stringify(wrapped), JSON.stringify(envelope), now + 120_000, user.id),
    ]);
    if (!added.results.length) {
      const same = await first(db,'SELECT id FROM solo_requests WHERE id = ? AND user_id = ? AND request = ?',id,user.id,JSON.stringify(envelope));
      if (!same) fail('solo_request_limit',429);
    }
    return json({ id }, 202);
  }
  if (request.method === 'GET') {
    const row = await first(db, 'SELECT reply FROM solo_requests WHERE id = ? AND user_id = ? AND expires_at > ?', id, user.id, now);
    if (!row) fail('solo_request_expired', 404);
    return json({ reply: row.reply ? JSON.parse(row.reply) : null });
  }
  if (request.method === 'PUT') {
    if (!user.isComputer) fail('computer_only',403);
    const input = await body(request);
    const reply = input.failed === true ? { failed: true } : validateEnvelope(input.reply,scope,'computer');
    const updated = await run(db,`UPDATE solo_requests SET reply = ? WHERE id = ? AND key_id = ? AND claimed_at IS NOT NULL AND expires_at > ?`,
      JSON.stringify(reply),id,user.publicKeyId || '',now);
    if (!updated.meta.changes) fail('solo_request_expired',404);
    return json({ ok: true });
  }
  fail('method_not_allowed',405);
}

export async function api(request, env, ctx) {
  const url = new URL(request.url);
  const path = url.pathname;
  if (request.method === 'OPTIONS') return new Response(null, { status: 204 });
  if (path === '/api/time') return json({ serverTime: Date.now() });
  if (path === '/api/health') return json({ ok: true, transport: 'https-polling' });
  if (path === '/api/config') return json({ capacity: ROOM_CAPACITY, maxEnvelopeBytes: MAX_ENVELOPE_BYTES, envelopeLogLimit: ENVELOPE_LOG_LIMIT, transport: 'https-polling' });
  const db = env.DB;
  if (!db) fail('database_unavailable', 503);
  // Cleanup must not sit on the request path; it is throttled per isolate anyway.
  if (ctx?.waitUntil) ctx.waitUntil(pruneExpiredRooms(db).catch(() => {}));
  else void pruneExpiredRooms(db).catch(() => {});

  const invitation = /^\/api\/invitations\/([A-Za-z0-9_-]{32,64})(\/accept)?$/.exec(path);
  if (invitation) return handleInvitation(db, request, invitation[1], Boolean(invitation[2]));
  const soloRequest = /^\/api\/solo\/requests\/([A-Za-z0-9_-]{32,64})$/.exec(path);
  if (soloRequest) return handleSoloRequest(db, request, soloRequest[1]);

  if (path === '/api/auth/login' && request.method === 'POST') {
    const input = await body(request);
    if (String(input.username || '').trim().toLowerCase() === 'admin') fail('bad_credentials', 401);
    const username = cleanUsername(input.username);
    if (!isValidUsername(username)) fail('bad_username');
    if (isComputerUsername(username)) fail('account_not_found', 404);
    const usernameKey = username.toLowerCase();
    const user = await first(db, `SELECT ${ACCOUNT_COLUMNS} FROM users u WHERE u.username_key = ? AND is_computer = 0`, usernameKey);
    if (!user) fail('account_not_found', 404);
    const now = Date.now();
    const token = random(24);
    await run(db, 'INSERT INTO account_tokens (token_hash, user_id, created_at) VALUES (?, ?, ?)', await hash(token), user.id, now);
    return json({ user: accountJson(user), token });
  }
  if (path === '/api/auth/admin-login' && request.method === 'POST') {
    const input = await body(request);
    if (input.username !== 'admin' || input.password !== 'admin') fail('bad_credentials', 401);
    const now = Date.now();
    const user = await ensureComputerUser(db, now);
    const token = random(24);
    await run(db, 'INSERT INTO account_tokens (token_hash, user_id, created_at, is_admin) VALUES (?, ?, ?, 1)', await hash(token), user.id, now);
    return json({ user: accountJson({ ...user, isAdmin: 1 }), token });
  }
  if (path === '/api/auth/me' && request.method === 'GET') {
    const user = await requireAccount(db, request);
    return json({ user: accountJson(user) });
  }

  if (path === '/api/me/rooms' && request.method === 'GET') {
    const user = await requireAccount(db, request);
    const now = Date.now();
    const rooms = await rows(db, `SELECT r.id AS roomId, r.mode, r.visibility, r.name,
      r.owner_user_id AS ownerUserId, r.created_at AS createdAt, r.last_active AS lastActive,
      (r.owner_user_id = ?) AS isOwner,
      (SELECT COUNT(*) FROM sessions s WHERE s.room_id = r.id AND s.kind = 'web' AND s.is_computer = 0 AND s.last_seen > ?) AS participants,
      EXISTS(SELECT 1 FROM sessions s WHERE s.room_id = r.id AND s.kind = 'agent' AND s.last_seen > ?) AS agentConnected
      FROM rooms r WHERE r.last_active > ? AND (r.owner_user_id = ? OR EXISTS(
        SELECT 1 FROM sessions m WHERE m.room_id = r.id AND m.user_id = ?))
      ORDER BY r.last_active DESC LIMIT 100`,
    user.id, now - LEASE_MS, now - LEASE_MS, now - ROOM_IDLE_MS, user.id, user.id);
    return json({ rooms: rooms.map(room => ({
      ...room,
      isOwner: Boolean(room.isOwner),
      participants: Number(room.participants) || 0,
      capacity: ROOM_CAPACITY,
      agentConnected: Boolean(room.agentConnected),
    })) });
  }

  // The per-account personal library: favorites and keyword shortcuts. Both
  // are encrypted in the browser with a key the Worker never receives, so the
  // database only ever holds opaque ciphertext. Records apply to the account
  // rather than to one room.
  if (path === '/api/me/library') {
    const user = await requireAccount(db, request);
    if (request.method === 'GET') {
      const records = await rows(db,
        'SELECT kind, payload, updated_at AS updatedAt FROM user_library WHERE user_id = ?', user.id);
      const items = {};
      for (const record of records) {
        if (!isLibraryKind(record.kind)) continue;
        let payload;
        try { payload = JSON.parse(record.payload); } catch { continue; }
        items[record.kind] = { payload, updatedAt: Number(record.updatedAt) || 0 };
      }
      return json({ items });
    }
    if (request.method === 'PUT') {
      const input = await body(request, LIBRARY_BODY_MAX_BYTES);
      const kind = String(input.kind || '');
      if (!isLibraryKind(kind)) fail('bad_library_kind');
      const payload = cleanLibraryPayload(input.payload);
      if (!payload) fail('bad_library_payload');
      const now = Date.now();
      await run(db,
        `INSERT INTO user_library (user_id, kind, payload, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(user_id, kind) DO UPDATE SET payload = excluded.payload, updated_at = excluded.updated_at`,
        user.id, kind, JSON.stringify(payload), now);
      return json({ kind, updatedAt: now });
    }
    fail('method_not_allowed', 405);
  }

  // The extension publishes its P-256 public key once. Owners wrap room keys
  // to it; the Worker only stores and relays the wrapper.
  if (path === '/api/computer/key') {
    if (request.method === 'GET') {
      const row = await computerRow(db);
      const seen = Number(row?.computerSeenAt || 0);
      return json({
        publicKey: row?.publicKey ? JSON.parse(row.publicKey) : null,
        keyId: row?.publicKeyId || '',
        online: Boolean(row?.publicKey) && Date.now() - seen < COMPUTER_ONLINE_MS,
        soloAvailable: Boolean(row?.publicKey) && Date.now() - Number(row.soloSeenAt || 0) < COMPUTER_ONLINE_MS,
        lastSeenAt: seen,
      });
    }
    if (request.method === 'POST') {
      const user = await requireAccount(db, request);
      if (!user.isComputer) fail('computer_only', 403);
      const input = await body(request);
      const publicKey = cleanComputerPublicKey(input.publicKey);
      if (!publicKey) fail('bad_public_key');
      const keyId = await computerKeyId(publicKey);
      const now = Date.now();
      await run(db, 'UPDATE users SET public_key = ?, solo_seen_at = CASE WHEN public_key_id = ? THEN solo_seen_at ELSE 0 END, public_key_id = ?, computer_seen_at = ? WHERE id = ?',
        JSON.stringify(publicKey), keyId, keyId, now, user.id);
      return json({ keyId, publicKey });
    }
    fail('method_not_allowed', 405);
  }
  if (path === '/api/computer/settings') {
    if (request.method === 'GET' || request.method === 'PUT') {
      const user = await requireAccount(db, request);
      if (!user.isComputer) fail('computer_only', 403);
      if (request.method === 'GET') {
        return json({ settings: settingsFor(user) });
      }
      const settings = normalizeAgentSettings(await body(request, COMPUTER_SETTINGS_MAX_BYTES));
      await run(db, 'UPDATE users SET computer_settings = ? WHERE id = ?',
        serializeAgentSettings(settings), user.id);
      return json({ settings });
    }
    fail('method_not_allowed', 405);
  }
  if (path === '/api/computer/rooms' && request.method === 'GET') {
    const user = await requireAccount(db, request);
    if (!user.isComputer) fail('computer_only', 403);
    const settings = settingsFor(user);
    const keyId = user.publicKeyId || '';
    if (!keyId) return json({ keyId, settings, rooms: [] });
    const now = Date.now();
    const slots = Math.min(2, Math.max(0, Number.parseInt(request.headers.get('X-WT-Solo-Slots'), 10) || 0));
    let soloJobs = [];
    if (request.headers.has('X-WT-Solo-Slots')) {
      await run(db, 'UPDATE users SET computer_seen_at = ?, solo_seen_at = ? WHERE id = ?', now, now, user.id);
      if (slots) soloJobs = await rows(db, `UPDATE solo_requests SET claimed_at = ?
        WHERE id IN (SELECT id FROM solo_requests WHERE key_id = ? AND claimed_at IS NULL AND expires_at > ?
          ORDER BY expires_at LIMIT ?) RETURNING id, user_id AS userId, wrapped_key AS wrappedKey, request`, now, keyId, now, slots);
    } else await touchComputer(db, now);
    const list = await rows(db, `SELECT r.id AS roomId, r.mode, r.created_at AS createdAt, r.last_active AS lastActive,
      r.computer_key AS computerKey,
      (SELECT COUNT(*) FROM sessions s WHERE s.room_id = r.id AND s.kind = 'web' AND s.is_computer = 0 AND s.last_seen > ?) AS participants,
      EXISTS(SELECT 1 FROM sessions s WHERE s.room_id = r.id AND s.kind = 'agent' AND s.last_seen > ?) AS agentConnected
      FROM rooms r WHERE r.computer_key_id = ? AND r.computer_key IS NOT NULL AND r.last_active > ?
      ORDER BY r.last_active DESC LIMIT 50`, now - LEASE_MS, now - LEASE_MS, keyId, now - ROOM_IDLE_MS);
    return json({
      keyId,
      settings,
      ...(soloJobs.length ? { soloJobs: soloJobs.map(job => ({ ...job, wrappedKey: JSON.parse(job.wrappedKey), request: JSON.parse(job.request) })) } : {}),
      rooms: list.map(({ computerKey, ...room }) => ({
        ...room,
        participants: Number(room.participants) || 0,
        capacity: ROOM_CAPACITY,
        agentConnected: Boolean(room.agentConnected),
        wrappedKey: JSON.parse(computerKey),
        idleExpiresAt: room.lastActive + ROOM_IDLE_MS,
      })),
    });
  }
  if (path === '/api/admin/users' && (request.method === 'GET' || request.method === 'POST')) {
    await requireAdmin(db, request);
    if (request.method === 'GET') {
      const users = await rows(db, 'SELECT id, username, display_name AS displayName, created_at AS createdAt FROM users WHERE is_computer = 0 ORDER BY username_key LIMIT 200');
      return json({ users });
    }
    const input = await body(request);
    const username = cleanUsername(input.username);
    if (!isValidUsername(username) || isComputerUsername(username) || username.toLowerCase() === 'admin') fail('bad_username');
    const usernameKey = username.toLowerCase();
    const exists = await first(db, 'SELECT id FROM users WHERE username_key = ?', usernameKey);
    if (exists) fail('username_taken', 409);
    const now = Date.now();
    const id = `u-${random(9)}`;
    const created = await run(db, 'INSERT OR IGNORE INTO users (id, username, username_key, display_name, is_computer, created_at) VALUES (?, ?, ?, ?, 0, ?)', id, username, usernameKey, username, now);
    if (!created.meta.changes) fail('username_taken', 409);
    return json({ user: { id, username, displayName: username, createdAt: now } }, 201);
  }
  if (path === '/api/admin/rooms' && request.method === 'GET') {
    await requireAdmin(db, request);
    const now = Date.now();
    const list = await rows(db, `SELECT r.id AS roomId, r.mode, r.visibility, r.name,
      r.owner_user_id AS ownerUserId, u.display_name AS ownerName,
      r.created_at AS createdAt, r.last_active AS lastActive,
      (SELECT COUNT(*) FROM sessions s WHERE s.room_id = r.id AND s.kind = 'web' AND s.is_computer = 0 AND s.last_seen > ?) AS participants,
      EXISTS(SELECT 1 FROM sessions s WHERE s.room_id = r.id AND s.kind = 'agent' AND s.last_seen > ?) AS agentConnected,
      ? AS capacity
      FROM rooms r LEFT JOIN users u ON u.id = r.owner_user_id
      WHERE r.last_active > ? ORDER BY r.last_active DESC LIMIT 200`, now - LEASE_MS, now - LEASE_MS, ROOM_CAPACITY, now - ROOM_IDLE_MS);
    return json({
      rooms: list.map(room => ({
        ...room,
        participants: Number(room.participants) || 0,
        agentConnected: Boolean(room.agentConnected),
      })),
    });
  }
  const adminUserMatch = /^\/api\/admin\/users\/([A-Za-z0-9_-]{1,80})$/.exec(path);
  if (adminUserMatch && request.method === 'DELETE') {
    await requireAdmin(db, request);
    const id = adminUserMatch[1];
    const user = await first(db, 'SELECT id, username, is_computer AS isComputer FROM users WHERE id = ?', id);
    if (!user) fail('account_not_found', 404);
    if (user.isComputer) fail('computer_account', 403);
    await db.batch([
      statement(db, 'DELETE FROM rooms WHERE owner_user_id = ?', id),
      statement(db, 'DELETE FROM sessions WHERE user_id = ?', id),
      statement(db, 'DELETE FROM account_tokens WHERE user_id = ?', id),
      statement(db, 'DELETE FROM users WHERE id = ?', id),
    ]);
    return json({ ok: true, userId: id, username: user.username });
  }
  const adminRoomMatch = /^\/api\/admin\/rooms\/([A-Z0-9]{6})$/.exec(path);
  if (adminRoomMatch && request.method === 'DELETE') {
    await requireAdmin(db, request);
    const id = adminRoomMatch[1];
    const room = await first(db, 'SELECT id, mode, visibility FROM rooms WHERE id = ?', id);
    if (!room) fail('room_not_found', 404);
    await run(db, 'DELETE FROM rooms WHERE id = ?', id);
    return json({ ok: true, roomId: room.id, mode: room.mode });
  }
  const computerRoomMatch = /^\/api\/computer\/rooms\/([A-Z0-9]{6})$/.exec(path);
  if (computerRoomMatch && request.method === 'DELETE') {
    const user = await requireAdmin(db, request);
    const room = await first(db, 'SELECT id FROM rooms WHERE id = ? AND computer_key_id = ? AND computer_key IS NOT NULL', computerRoomMatch[1], user.publicKeyId || '');
    if (!room) fail('room_not_found', 404);
    await run(db, 'DELETE FROM rooms WHERE id = ?', room.id);
    return json({ ok: true, roomId: room.id });
  }

  if (path === '/api/rooms' && request.method === 'POST') {
    const user = await requireAccount(db, request);
    const input = await body(request);
    const mode = (input.mode === 'public' || input.visibility === 'public') ? 'public' : input.mode === 'shared' ? 'shared' : 'solo';
    const visibility = mode === 'public' ? 'public' : 'private';
    const name = visibility === 'public' ? cleanRoomName(input.name) || '未命名放映室' : '';
    const ownerToken = random();
    const ownerHash = await hash(ownerToken);
    const now = Date.now();
    // Lazy cleanup runs on creation, never on every polling request.
    await run(db, 'DELETE FROM rooms WHERE id IN (SELECT id FROM rooms WHERE last_active < ? LIMIT 50)', now - ROOM_IDLE_MS);
    for (let attempt = 0; attempt < 5; attempt++) {
      const id = Array.from(crypto.getRandomValues(new Uint8Array(6)), b => ROOM_ID_ALPHABET[b % ROOM_ID_ALPHABET.length]).join('');
      const result = await run(db, `INSERT OR IGNORE INTO rooms (id, owner_hash, visibility, name, mode, owner_user_id, created_at, last_active)
        SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE NOT EXISTS(SELECT 1 FROM watch_invitations WHERE room_id = ? AND expires_at > ?)`, id, ownerHash, visibility, name, mode, user.id, now, now, id, now);
      if (result.meta.changes) return json({ roomId: id, ownerToken, capacity: ROOM_CAPACITY, visibility, mode, name }, 201);
    }
    fail('room_creation_failed', 503);
  }
  if (path === '/api/rooms/public' && request.method === 'GET') {
    const now = Date.now();
    const rooms = await rows(db, `SELECT r.id AS roomId, r.name, r.created_at AS createdAt, r.last_active AS lastActive,
      (SELECT COUNT(*) FROM sessions s WHERE s.room_id = r.id AND s.kind = 'web' AND s.is_computer = 0 AND s.last_seen > ?) AS participants,
      EXISTS(SELECT 1 FROM sessions s WHERE s.room_id = r.id AND s.kind = 'agent' AND s.last_seen > ?) AS agentConnected,
      ? AS capacity FROM rooms r WHERE r.visibility = 'public' AND r.last_active > ? ORDER BY participants DESC, lastActive DESC LIMIT 50`, now - LEASE_MS, now - LEASE_MS, ROOM_CAPACITY, now - ROOM_IDLE_MS);
    return json({ rooms: rooms.map(room => ({ ...room, agentConnected: Boolean(room.agentConnected) })) });
  }
  const match = /^\/api\/rooms\/([A-Z0-9]{6})(?:\/(join|poll|messages|signals|activity|agent-token|computer-key|computer-join|leave))?$/.exec(path);
  if (!match) fail('not_found', 404);
  const [, id, action] = match;
  const room = await roomFor(db, id);
  if (!action) {
    if (request.method === 'GET') {
      return json({
        ...(await state(db, room)),
        envelopes: undefined,
        createdAt: room.created_at,
        visibility: room.visibility,
        mode: room.mode,
        name: room.name,
        ownerUserId: room.owner_user_id || '',
        computerKeyId: room.computer_key_id || '',
      });
    }
    if (request.method === 'PATCH' || request.method === 'DELETE') {
      const allowed = await roomOwnerAllowed(db, request, room);
      if (!allowed) fail('forbidden', 403);
      if (request.method === 'DELETE') {
        await run(db, 'DELETE FROM rooms WHERE id = ?', id);
        return json({ ok: true, roomId: id });
      }
      const input = await body(request);
      if (input.mode === 'shared' && room.visibility === 'private') {
        await run(db, "UPDATE rooms SET mode = 'shared', last_active = ? WHERE id = ? AND mode = 'solo'", Date.now(), id);
        return json({ roomId: id, mode: 'shared', visibility: 'private' });
      }
      if (room.visibility !== 'public') fail('name_only_for_public');
      const name = cleanRoomName(input.name);
      if (!name) fail('empty_name');
      await run(db, 'UPDATE rooms SET name = ?, last_active = ? WHERE id = ?', name, Date.now(), id);
      return json({ roomId: id, name, visibility: room.visibility });
    }
    fail('method_not_allowed', 405);
  }
  if (action === 'computer-key' && request.method === 'PUT') {
    const allowed = await roomOwnerAllowed(db, request, room);
    if (!allowed) fail('forbidden', 403);
    const input = await body(request);
    const wrapped = cleanWrappedRoomKey(input.wrappedKey);
    if (!wrapped) fail('bad_computer_key');
    const computer = await computerRow(db);
    if (!computer?.publicKeyId) fail('computer_key_missing', 409);
    if (wrapped.keyId !== computer.publicKeyId) {
      return json({ error: 'computer_key_changed', keyId: computer.publicKeyId }, 409);
    }
    await run(db, 'UPDATE rooms SET computer_key = ?, computer_key_id = ?, last_active = ? WHERE id = ?',
      JSON.stringify(wrapped), wrapped.keyId, Date.now(), id);
    return json({ ok: true, roomId: id, keyId: wrapped.keyId });
  }
  if (action === 'computer-join' && request.method === 'POST') {
    const user = await requireAccount(db, request);
    if (!user.isComputer) fail('computer_only', 403);
    if (!user.publicKeyId || !room.computer_key || room.computer_key_id !== user.publicKeyId) {
      fail('computer_key_missing', 409);
    }
    const now = Date.now();
    const token = random(24);
    await db.batch([
      statement(db, 'DELETE FROM agent_tokens WHERE room_id = ? AND (expires_at < ? OR token_hash NOT IN (SELECT token_hash FROM agent_tokens WHERE room_id = ? ORDER BY expires_at DESC LIMIT 19))', id, now, id),
      statement(db, 'INSERT INTO agent_tokens (token_hash, room_id, expires_at) VALUES (?, ?, ?)', await hash(token), id, now + 24 * 60 * 60_000),
    ]);
    await touchComputer(db, now);
    return json({ ok: true, roomId: id, token, mode: room.mode });
  }
  if (action === 'join' && request.method === 'POST') {
    const input = await body(request);
    if (!isValidClientId(input.clientId)) fail('bad_client');
    const kind = input.kind === 'agent' ? 'agent' : 'web';
    let user = null;
    if (kind === 'agent') {
      const grant = await first(db, 'SELECT token_hash FROM agent_tokens WHERE token_hash = ? AND room_id = ? AND expires_at > ?', await hash(String(input.roomToken || '')), id, Date.now());
      if (!grant) fail('bad_token', 403);
    } else {
      user = await userForAccountToken(db, input.sessionToken);
      if (!user) fail('auth_required', 401);
      // Solo rooms admit the owner and the computer resolver only.
      if (room.mode === 'solo' && !user.isComputer && user.id !== room.owner_user_id) fail('room_private', 403);
    }
    const isComputer = Boolean(user?.isComputer);
    const token = random();
    const tokenHash = await hash(token);
    const now = Date.now();
    // Capacity and takeover are checked inside the INSERT, avoiding read/write races.
    // The computer resolver never takes a viewer seat.
    const result = await run(db, `INSERT INTO sessions (token_hash, room_id, client_id, session_id, name, kind, user_id, username, is_computer, joined_at, last_seen)
      SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE EXISTS(SELECT 1 FROM rooms WHERE id = ?)
      AND (? = 1
      OR (SELECT COUNT(*) FROM sessions WHERE room_id = ? AND kind = ? AND last_seen > ? AND (kind = 'agent' OR is_computer = 0)) < ?
      OR EXISTS(SELECT 1 FROM sessions WHERE room_id = ? AND client_id = ? AND kind = ?))
      ON CONFLICT(room_id, client_id, kind) DO UPDATE SET token_hash = excluded.token_hash, session_id = excluded.session_id, name = excluded.name, user_id = excluded.user_id, username = excluded.username, is_computer = excluded.is_computer, last_seen = excluded.last_seen`,
      tokenHash, id, input.clientId, String(input.sessionId || '').slice(0, 64), (user ? user.displayName : cleanName(input.name)) || '匿名', kind,
      user?.id || '', user?.username || '', isComputer ? 1 : 0, now, now,
      id,
      kind === 'web' && isComputer ? 1 : 0,
      id, kind, now - LEASE_MS, kind === 'web' ? ROOM_CAPACITY : 3,
      id, input.clientId, kind);
    if (!result.meta.changes) fail(kind === 'web' ? 'room_full' : 'agent_limit', 409);
    await run(db, 'UPDATE rooms SET last_active = ? WHERE id = ?', now, id);
    // Agent replay begins at the current cursor; old fetch requests must not run again.
    const snapshot = await state(db, room);
    return json({ ok: true, token, ...snapshot });
  }
  const session = await sessionFor(db, request, id);
  if (action === 'poll' && request.method === 'GET') {
    const after = Number(url.searchParams.get('after') || 0);
    if (!Number.isSafeInteger(after) || after < 0) fail('bad_cursor');
    const now = Date.now();
    // Refresh leases every 20 seconds, instead of writing on every poll.
    if (session.last_seen < now - 20_000) await run(db,
      'UPDATE sessions SET last_seen = ? WHERE token_hash = ?', now, session.token_hash);
    return json(await state(db, room, after));
  }
  if (action === 'activity' && request.method === 'POST') {
    const now = Date.now();
    const input = await body(request);
    if (input.playing === true && session.kind === 'web' && now - room.last_active >= 60_000) {
      await run(db, 'UPDATE rooms SET last_active = ? WHERE id = ?', now, id);
    }
    return json({ serverTime: now });
  }
  if (action === 'signals' && request.method === 'POST') {
    if (session.kind !== 'web') fail('web_only', 403);
    const e = validateEnvelope(await body(request), id, session.client_id, true);
    if (e.channel !== 'signal' || !SIGNAL_SLOTS.has(e.slot)
      || typeof e.sessionId !== 'string' || !e.sessionId || e.sessionId !== session.session_id
      || (e.slot !== 'response' && e.ciphertext.length > SIGNAL_SMALL_MAX_CHARS)) fail('bad_signal');
    const now = Date.now();
    // The WHERE on the upsert is the concurrency boundary: old sequences and
    // bursts never refresh TTL. Slots have independent rate limits.
    const result = await run(db, `INSERT INTO room_signals
      (token_hash, slot, client_seq, nonce, ciphertext, server_time, expires_at)
      SELECT ?, ?, ?, ?, ?, ?, ? WHERE EXISTS(SELECT 1 FROM sessions
        WHERE token_hash = ? AND room_id = ? AND kind = 'web' AND client_id = ? AND session_id = ? AND last_seen > ?)
      ON CONFLICT(token_hash, slot) DO UPDATE SET client_seq = excluded.client_seq,
        nonce = excluded.nonce, ciphertext = excluded.ciphertext,
        server_time = excluded.server_time, expires_at = excluded.expires_at
      WHERE excluded.client_seq > room_signals.client_seq AND excluded.server_time - room_signals.server_time >= ?`,
    session.token_hash, e.slot, e.clientSeq, e.nonce, e.ciphertext, now, now + SIGNAL_TTL_MS,
    session.token_hash, id, e.senderId, e.sessionId, now - LEASE_MS, SIGNAL_INTERVAL_MS);
    if (!result.meta.changes) {
      const previous = await first(db, 'SELECT client_seq FROM room_signals WHERE token_hash = ? AND slot = ?', session.token_hash, e.slot);
      if (!previous) fail('session_expired', 401);
      if (e.clientSeq > previous.client_seq) fail('signal_rate_limited', 429);
    }
    return json({ ok: true });
  }
  if (action === 'messages' && request.method === 'POST') {
    const e = validateEnvelope(await body(request), id, session.client_id);
    const now = Date.now();
    await db.batch([
      statement(db, `INSERT OR IGNORE INTO envelopes (room_id, sender_id, client_seq, nonce, ciphertext, server_time)
        SELECT ?, ?, ?, ?, ?, ? WHERE EXISTS(SELECT 1 FROM rooms WHERE id = ?)`, id, e.senderId, e.clientSeq, e.nonce, e.ciphertext, now, id),
      statement(db, 'UPDATE rooms SET last_active = ? WHERE id = ?', now, id),
      statement(db, 'DELETE FROM envelopes WHERE room_id = ? AND seq < COALESCE((SELECT seq FROM envelopes WHERE room_id = ? ORDER BY seq DESC LIMIT 1 OFFSET ?), 0)', id, id, ENVELOPE_LOG_LIMIT - 1),
    ]);
    return json({ ok: true });
  }
  if (action === 'agent-token' && request.method === 'POST') {
    // Only a web session opened by the preset computer account may pair the
    // resolver. Viewer accounts cannot turn a room into a resolver.
    if (session.kind !== 'web' || !session.is_computer) fail('computer_only', 403);
    const token = random(24);
    await db.batch([
      statement(db, 'DELETE FROM agent_tokens WHERE room_id = ? AND (expires_at < ? OR token_hash NOT IN (SELECT token_hash FROM agent_tokens WHERE room_id = ? ORDER BY expires_at DESC LIMIT 19))', id, Date.now(), id),
      statement(db, 'INSERT INTO agent_tokens (token_hash, room_id, expires_at) VALUES (?, ?, ?)', await hash(token), id, Date.now() + 24 * 60 * 60_000),
    ]);
    return json({ ok: true, token });
  }
  if (action === 'leave' && request.method === 'POST') {
    const now = Date.now();
    await run(db, 'DELETE FROM room_signals WHERE token_hash = ?', session.token_hash);
    await run(db, 'UPDATE sessions SET last_seen = ? WHERE token_hash = ?', now - LEASE_MS - 1, session.token_hash);
    const people = await first(db, "SELECT COUNT(*) AS count FROM sessions WHERE room_id = ? AND kind = 'web' AND is_computer = 0 AND last_seen > ?", id, now - LEASE_MS);
    if (!Number(people?.count)) await run(db, 'UPDATE rooms SET last_active = ? WHERE id = ?', now, id);
    return json({ ok: true });
  }
  fail('method_not_allowed', 405);
}

export default {
  async fetch(request, env, ctx) {
    try { return await api(request, env, ctx); }
    catch (error) {
      if (!error.status) console.error('WatchTogether API failure', error.message);
      return json({ error: error.status ? error.message : 'internal_error' }, error.status || 500);
    }
  },
};
