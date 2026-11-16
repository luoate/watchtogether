// Room encryption for the web viewer.
//
// Web Crypto (`crypto.subtle`) only exists in secure contexts: HTTPS or
// localhost. When phones open the dev server over a LAN IP such as
// http://192.168.1.20:5173, `crypto.subtle` is undefined, so the shared
// Web-Crypto-only cipher cannot derive a key. Fall back to @noble's audited
// pure-JS AES-256-GCM + HKDF-SHA256 implementation, which produces exactly
// the same wire format as the Web Crypto path used by the extension, Node
// scripts, and browsers on localhost/HTTPS.
import {
  b64urlDecode,
  b64urlEncode,
  cipherAad,
  cipherMetadata,
  createCipher as createWebCryptoCipher,
  randomBytes,
} from '@wt/shared';
import { gcm } from '@noble/ciphers/aes.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';

const te = new TextEncoder();
const td = new TextDecoder();

export function hasWebCrypto() {
  return Boolean(globalThis.crypto?.subtle);
}

// Exported so a Node check can force this path even though Node has Web Crypto.
export function createNobleCipher(roomKeyB64, roomId) {
  const raw = b64urlDecode(roomKeyB64);
  if (raw.length !== 32) throw new Error('roomKey must be 32 bytes');

  const aesKey = hkdf(
    sha256,
    raw,
    te.encode(roomId),
    te.encode('wt-room-v1'),
    32,
  );

  return {
    async seal(senderId, clientSeq, event, options) {
      const metadata = cipherMetadata(options);
      const additionalData = cipherAad({ roomId, senderId, clientSeq, ...metadata }, options);
      const nonce = randomBytes(12);
      const plaintext = te.encode(JSON.stringify(event));
      const ciphertext = gcm(aesKey, nonce, additionalData)
        .encrypt(plaintext);
      return {
        v: 1,
        roomId,
        senderId,
        clientSeq,
        ...metadata,
        nonce: b64urlEncode(nonce),
        ciphertext: b64urlEncode(ciphertext),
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
      const plaintext = gcm(aesKey, nonce, additionalData)
        .decrypt(ciphertext);
      return JSON.parse(td.decode(plaintext));
    },
  };
}

export async function createCipher(roomKeyB64, roomId) {
  if (hasWebCrypto()) return createWebCryptoCipher(roomKeyB64, roomId);
  return createNobleCipher(roomKeyB64, roomId);
}
