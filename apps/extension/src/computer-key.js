// Wrapping a room key for the always-online computer resolver.
//
// The web client encrypts the 32-byte room key to the extension's P-256 public
// key with ECDH + HKDF-SHA256 + AES-256-GCM. The server only ever stores and
// relays this wrapper; the room key itself never leaves the browser or the
// extension in plaintext. This file is copied verbatim into
// apps/extension/src/computer-key.js by `npm run sync:shared`, so it must stay
// dependency-free and rely only on Web Crypto.
import { b64urlDecode, b64urlEncode, randomBytes } from './crypto.js';

const te = new TextEncoder();
export const COMPUTER_KEY_INFO = 'wt-computer-key-v1';
export const COMPUTER_KEY_VERSION = 1;

function assertPublicJwk(jwk) {
  if (!jwk || jwk.kty !== 'EC' || jwk.crv !== 'P-256'
    || typeof jwk.x !== 'string' || typeof jwk.y !== 'string') {
    throw new Error('invalid computer public key');
  }
  if (b64urlDecode(jwk.x).length !== 32 || b64urlDecode(jwk.y).length !== 32) {
    throw new Error('invalid computer public key');
  }
}

function publicJwk(jwk) {
  assertPublicJwk(jwk);
  return { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y, ext: true };
}

async function importPublic(jwk) {
  return crypto.subtle.importKey(
    'jwk',
    publicJwk(jwk),
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    [],
  );
}

async function deriveAesKey(privateJwk, peerPublicJwk, roomId, usages) {
  const privateKey = await crypto.subtle.importKey(
    'jwk',
    {
      kty: 'EC',
      crv: 'P-256',
      x: privateJwk.x,
      y: privateJwk.y,
      d: privateJwk.d,
      ext: true,
    },
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    ['deriveBits'],
  );
  const peer = await importPublic(peerPublicJwk);
  const shared = await crypto.subtle.deriveBits(
    { name: 'ECDH', public: peer },
    privateKey,
    256,
  );
  const hkdf = await crypto.subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: te.encode(roomId),
      info: te.encode(COMPUTER_KEY_INFO),
    },
    hkdf,
    { name: 'AES-GCM', length: 256 },
    false,
    usages,
  );
}

function keyAad(roomId, keyId) {
  return te.encode(`${COMPUTER_KEY_INFO}|${roomId}|${keyId}`);
}

export async function generateComputerKeyPair() {
  const pair = await crypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    ['deriveKey', 'deriveBits'],
  );
  const pub = await crypto.subtle.exportKey('jwk', pair.publicKey);
  const priv = await crypto.subtle.exportKey('jwk', pair.privateKey);
  return {
    publicKey: { kty: 'EC', crv: 'P-256', x: pub.x, y: pub.y },
    privateKey: { kty: 'EC', crv: 'P-256', x: priv.x, y: priv.y, d: priv.d },
  };
}

// Short, stable fingerprint of the public key. Rooms remember it so a stale
// wrapper is rejected after the extension regenerates its keypair.
export async function computerKeyId(publicKey) {
  assertPublicJwk(publicKey);
  const digest = await crypto.subtle.digest(
    'SHA-256',
    te.encode(`P-256|${publicKey.x}|${publicKey.y}`),
  );
  return b64urlEncode(new Uint8Array(digest)).slice(0, 22);
}

export function validateWrappedRoomKey(wrapped) {
  if (!wrapped || wrapped.v !== COMPUTER_KEY_VERSION) throw new Error('invalid wrapped key');
  if (typeof wrapped.keyId !== 'string' || !/^[A-Za-z0-9_-]{16,44}$/.test(wrapped.keyId)) {
    throw new Error('invalid wrapped key id');
  }
  assertPublicJwk(wrapped.epk);
  if (b64urlDecode(wrapped.nonce).length !== 12) throw new Error('invalid wrapped key nonce');
  if (b64urlDecode(wrapped.ciphertext).length !== 48) {
    throw new Error('invalid wrapped key length');
  }
  return wrapped;
}

// roomKeyB64 is the existing base64url room key. Returns a JSON-safe wrapper
// that can be stored on the room row.
export async function wrapRoomKey(publicKey, roomKeyB64, roomId) {
  const keyId = await computerKeyId(publicKey);
  const roomKey = b64urlDecode(roomKeyB64);
  if (roomKey.length !== 32) throw new Error('roomKey must be 32 bytes');

  const ephemeral = await crypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    ['deriveBits'],
  );
  const epk = await crypto.subtle.exportKey('jwk', ephemeral.publicKey);
  const peer = await importPublic(publicKey);
  const shared = await crypto.subtle.deriveBits(
    { name: 'ECDH', public: peer },
    ephemeral.privateKey,
    256,
  );
  const hkdf = await crypto.subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey']);
  const aesKey = await crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: te.encode(roomId),
      info: te.encode(COMPUTER_KEY_INFO),
    },
    hkdf,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt'],
  );
  const nonce = randomBytes(12);
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: nonce, additionalData: keyAad(roomId, keyId) },
    aesKey,
    roomKey,
  );
  return {
    v: COMPUTER_KEY_VERSION,
    keyId,
    epk: { kty: 'EC', crv: 'P-256', x: epk.x, y: epk.y },
    nonce: b64urlEncode(nonce),
    ciphertext: b64urlEncode(new Uint8Array(ciphertext)),
  };
}

// Returns the room key as base64url, or throws when the wrapper is stale,
// tampered with, or wrapped for a different room/key.
export async function unwrapRoomKey(privateKey, roomId, wrapped) {
  validateWrappedRoomKey(wrapped);
  const ownId = await computerKeyId(privateKey);
  if (wrapped.keyId !== ownId) throw new Error('wrapped key is for another computer key');

  const aesKey = await deriveAesKey(privateKey, wrapped.epk, roomId, ['decrypt']);
  const plaintext = await crypto.subtle.decrypt(
    {
      name: 'AES-GCM',
      iv: b64urlDecode(wrapped.nonce),
      additionalData: keyAad(roomId, wrapped.keyId),
    },
    aesKey,
    b64urlDecode(wrapped.ciphertext),
  );
  const key = new Uint8Array(plaintext);
  if (key.length !== 32) throw new Error('unexpected room key length');
  return b64urlEncode(key);
}
