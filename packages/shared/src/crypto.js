// Shared browser/Node Web Crypto helpers.
// This file is copied verbatim into apps/extension/src/crypto.js by
// `npm run sync:shared`; keep it dependency-free.

const te = new TextEncoder();
const td = new TextDecoder();

export function b64urlEncode(bytes) {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < view.length; i += chunk) {
    binary += String.fromCharCode(...view.subarray(i, i + chunk));
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function b64urlDecode(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]*$/.test(value)) {
    throw new Error('invalid base64url');
  }
  const padded = value.replace(/-/g, '+').replace(/_/g, '/');
  const binary = atob(padded + '='.repeat((4 - (padded.length % 4)) % 4));
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
  return out;
}

export function randomBytes(length = 32) {
  const out = new Uint8Array(length);
  crypto.getRandomValues(out);
  return out;
}

export function randomToken(length = 32) {
  return b64urlEncode(randomBytes(length));
}

export function randomId(prefix = '') {
  return `${prefix}${randomToken(9)}`;
}

export function generateRoomKey() {
  return randomToken(32);
}

// History AAD must stay byte-for-byte compatible with v1 clients.
export function cipherMetadata(options) {
  if (options === undefined) return {};
  if (options?.channel !== 'signal' || !['status', 'request', 'response'].includes(options.slot)
    || typeof options.sessionId !== 'string' || !options.sessionId.trim()) {
    throw new Error('invalid signal metadata');
  }
  return { channel: 'signal', slot: options.slot, sessionId: options.sessionId };
}

export function cipherAad(envelope, options) {
  const { roomId, senderId, clientSeq } = envelope;
  if (options === undefined) {
    if (envelope.channel !== undefined || envelope.slot !== undefined || envelope.sessionId !== undefined) {
      throw new Error('envelope channel mismatch');
    }
    return te.encode(`v1|${roomId}|${senderId}|${clientSeq}`);
  }
  if (options?.channel !== 'signal' || envelope.channel !== 'signal') {
    throw new Error('envelope channel mismatch');
  }
  const metadata = cipherMetadata(envelope);
  if ((options.slot !== undefined && options.slot !== metadata.slot)
    || (options.sessionId !== undefined && options.sessionId !== metadata.sessionId)) {
    throw new Error('signal metadata mismatch');
  }
  return te.encode(JSON.stringify([1, roomId, senderId, clientSeq,
    metadata.channel, metadata.slot, metadata.sessionId]));
}

export async function createCipher(roomKeyB64, roomId) {
  const raw = b64urlDecode(roomKeyB64);
  if (raw.length !== 32) throw new Error('roomKey must be 32 bytes');

  const hkdf = await crypto.subtle.importKey('raw', raw, 'HKDF', false, ['deriveKey']);
  const aesKey = await crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: te.encode(roomId),
      info: te.encode('wt-room-v1'),
    },
    hkdf,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );

  return {
    async seal(senderId, clientSeq, event, options) {
      const metadata = cipherMetadata(options);
      const additionalData = cipherAad({ roomId, senderId, clientSeq, ...metadata }, options);
      const nonce = randomBytes(12);
      const plaintext = te.encode(JSON.stringify(event));
      const ciphertext = await crypto.subtle.encrypt(
        {
          name: 'AES-GCM',
          iv: nonce,
          additionalData,
        },
        aesKey,
        plaintext,
      );
      return {
        v: 1,
        roomId,
        senderId,
        clientSeq,
        ...metadata,
        nonce: b64urlEncode(nonce),
        ciphertext: b64urlEncode(new Uint8Array(ciphertext)),
      };
    },

    async open(envelope, options) {
      if (!envelope || envelope.v !== 1 || envelope.roomId !== roomId) {
        throw new Error('envelope room mismatch');
      }
      if (typeof envelope.senderId !== 'string' || !Number.isInteger(envelope.clientSeq)) {
        throw new Error('invalid envelope');
      }
      const additionalData = cipherAad(envelope, options);
      const nonce = b64urlDecode(envelope.nonce);
      const ciphertext = b64urlDecode(envelope.ciphertext);
      const plaintext = await crypto.subtle.decrypt(
        {
          name: 'AES-GCM',
          iv: nonce,
          additionalData,
        },
        aesKey,
        ciphertext,
      );
      return JSON.parse(td.decode(plaintext));
    },
  };
}
