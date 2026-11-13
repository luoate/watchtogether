// Logical message types. The server never sees these in privacy mode: they
// live inside the AES-GCM ciphertext. It only routes the outer envelope.
export const MSG = Object.freeze({
  CHAT: 'chat',
  PLAYBACK: 'playback',
  ITEM: 'item',
  AGENT_FETCH: 'agent:fetch',
  AGENT_ERROR: 'agent:error',
  QUEUE_ADD: 'queue:add',
  QUEUE_NEXT: 'queue:next',
  QUEUE_PREV: 'queue:prev',
  QUEUE_JUMP: 'queue:jump',
  QUEUE_EDIT: 'queue:edit',
  FEED_REQUEST: 'feed:request',
  FEED_ITEMS: 'feed:items',
  SEARCH_REQUEST: 'search:request',
  SEARCH_ITEMS: 'search:items',
  SYNC_REQUEST: 'sync:request',
  SYNC_STATE: 'sync:state',
});

export const MAX_QUEUE_ITEMS = 100;
export const MAX_FEED_BATCH = 12;

export const PROTOCOL_VERSION = 1;
export const MAX_ENVELOPE_BYTES = 64 * 1024;
export const ENVELOPE_LOG_LIMIT = 500;
export const ROOM_CAPACITY = 3;
export const ROOM_ID_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export function isValidRoomId(value) {
  return typeof value === 'string' && /^[A-Z2-9]{6}$/.test(value);
}

export function isValidClientId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{3,64}$/.test(value);
}

export function cleanName(value) {
  return String(value || '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 32);
}

// Public rooms have no secret: the key is derived from the room ID so anyone
// who knows the room number can decode the room. This is intentional (the
// room is listed on the home page). It still goes through the same AEAD path,
// so the relay server never sees plaintext. Never use this for private rooms.
const PUBLIC_ROOM_KEY_SALT = 'wt-public-room-v1:';

export function publicRoomKey(roomId) {
  const id = String(roomId || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
  if (id.length !== 6) throw new Error('invalid room id');
  let raw = PUBLIC_ROOM_KEY_SALT + id;
  while (raw.length < 32) raw += '.';
  const bytes = new TextEncoder().encode(raw.slice(0, 32));
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}
