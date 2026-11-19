// Delivering a room key to the always-online computer resolver.
//
// The extension publishes one P-256 public key. A room owner wraps the 32-byte
// room key to it here and stores only the wrapper on the room row; the server
// never sees the key. Web Crypto is used where available (HTTPS/localhost);
// plain HTTP on a LAN phone has no `crypto.subtle`, so the same wire format is
// produced with @noble's p256 + HKDF-SHA256 + AES-256-GCM.
import {
  b64urlDecode,
  b64urlEncode,
  openFollowReply as openFollowReplyWithWebCrypto,
  randomBytes,
  sealFollowRequest as sealFollowRequestWithWebCrypto,
  wrapRoomKey as wrapWithWebCrypto,
} from '@wt/shared';
import { p256 } from '@noble/curves/nist.js';
import { gcm } from '@noble/ciphers/aes.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { hasWebCrypto } from './crypto.js';

const te = new TextEncoder();
const td = new TextDecoder();
export const COMPUTER_KEY_INFO = 'wt-computer-key-v1';
const KEY_ID_PATTERN = /^[A-Za-z0-9_-]{16,44}$/;

function assertPublicKey(publicKey) {
  if (!publicKey || publicKey.kty !== 'EC' || publicKey.crv !== 'P-256'
    || typeof publicKey.x !== 'string' || typeof publicKey.y !== 'string') {
    throw new Error('电脑端公钥无效');
  }
  if (b64urlDecode(publicKey.x).length !== 32 || b64urlDecode(publicKey.y).length !== 32) {
    throw new Error('电脑端公钥无效');
  }
  return publicKey;
}

function keyAad(roomId, keyId) {
  return te.encode(`${COMPUTER_KEY_INFO}|${roomId}|${keyId}`);
}

function peerPoint(publicKey) {
  const point = new Uint8Array(65);
  point[0] = 4;
  point.set(b64urlDecode(publicKey.x), 1);
  point.set(b64urlDecode(publicKey.y), 33);
  return point;
}

export function computerKeyIdNoble(publicKey) {
  assertPublicKey(publicKey);
  return b64urlEncode(sha256(te.encode(`P-256|${publicKey.x}|${publicKey.y}`))).slice(0, 22);
}

export function wrapRoomKeyNoble(publicKey, roomKeyB64, roomId) {
  assertPublicKey(publicKey);
  const roomKey = b64urlDecode(roomKeyB64);
  if (roomKey.length !== 32) throw new Error('roomKey must be 32 bytes');

  const keyId = computerKeyIdNoble(publicKey);
  const ephemeral = p256.utils.randomSecretKey();
  const ephemeralPoint = p256.getPublicKey(ephemeral, false);
  const shared = p256.getSharedSecret(ephemeral, peerPoint(publicKey), false);
  const aesKey = hkdf(
    sha256,
    shared.slice(1, 33),
    te.encode(roomId),
    te.encode(COMPUTER_KEY_INFO),
    32,
  );

  const nonce = randomBytes(12);
  const ciphertext = gcm(aesKey, nonce, keyAad(roomId, keyId)).encrypt(roomKey);
  return {
    v: 1,
    keyId,
    epk: {
      kty: 'EC',
      crv: 'P-256',
      x: b64urlEncode(ephemeralPoint.slice(1, 33)),
      y: b64urlEncode(ephemeralPoint.slice(33, 65)),
    },
    nonce: b64urlEncode(nonce),
    ciphertext: b64urlEncode(ciphertext),
  };
}

export function unwrapRoomKeyNoble(privateKey, roomId, wrapped) {
  if (!wrapped || wrapped.v !== 1) throw new Error('包装密钥格式无效');
  if (typeof wrapped.keyId !== 'string' || !KEY_ID_PATTERN.test(wrapped.keyId)) {
    throw new Error('包装密钥格式无效');
  }
  assertPublicKey(wrapped.epk);
  if (b64urlDecode(wrapped.nonce).length !== 12) throw new Error('包装密钥格式无效');
  if (b64urlDecode(wrapped.ciphertext).length !== 48) throw new Error('包装密钥格式无效');

  const ownId = computerKeyIdNoble(privateKey);
  if (wrapped.keyId !== ownId) throw new Error('wrapped key is for another computer key');

  const secret = b64urlDecode(privateKey.d);
  if (secret.length !== 32) throw new Error('invalid computer private key');
  const shared = p256.getSharedSecret(secret, peerPoint(wrapped.epk), false);
  const aesKey = hkdf(
    sha256,
    shared.slice(1, 33),
    te.encode(roomId),
    te.encode(COMPUTER_KEY_INFO),
    32,
  );
  const plaintext = gcm(aesKey, b64urlDecode(wrapped.nonce), keyAad(roomId, wrapped.keyId))
    .decrypt(b64urlDecode(wrapped.ciphertext));
  if (plaintext.length !== 32) throw new Error('unexpected room key length');
  return b64urlEncode(plaintext);
}

// Same wrapper format on both paths, so a phone on plain HTTP can hand a key
// to the extension that unwraps it with Web Crypto.
export async function wrapRoomKeyForComputer(publicKey, roomKeyB64, roomId) {
  if (hasWebCrypto()) return wrapWithWebCrypto(publicKey, roomKeyB64, roomId);
  return wrapRoomKeyNoble(publicKey, roomKeyB64, roomId);
}

// ---------------------------------------------------------------------------
// Follow refresh over the room. The phone seals its handles to the computer's
// P-256 key; the computer answers with a symmetric reply sealed by a key the
// phone generated for this one request.
// ---------------------------------------------------------------------------

export const FOLLOW_SEAL_INFO = 'wt-follow-request-v1';
export const FOLLOW_REPLY_INFO = 'wt-follow-reply-v1';

function followSealAad(keyId) {
  return te.encode(`${FOLLOW_SEAL_INFO}|${keyId}`);
}

function followReplyAad(requestId) {
  return te.encode(`${FOLLOW_REPLY_INFO}|${requestId}`);
}

export function sealFollowRequestNoble(publicKey, request, requestId) {
  assertPublicKey(publicKey);
  const keyId = computerKeyIdNoble(publicKey);
  const ephemeral = p256.utils.randomSecretKey();
  const ephemeralPoint = p256.getPublicKey(ephemeral, false);
  const shared = p256.getSharedSecret(ephemeral, peerPoint(publicKey), false);
  const aesKey = hkdf(
    sha256,
    shared.slice(1, 33),
    te.encode(requestId),
    te.encode(FOLLOW_SEAL_INFO),
    32,
  );
  const nonce = randomBytes(12);
  const ciphertext = gcm(aesKey, nonce, followSealAad(keyId))
    .encrypt(te.encode(JSON.stringify(request)));
  return {
    v: 1,
    keyId,
    epk: {
      kty: 'EC', crv: 'P-256',
      x: b64urlEncode(ephemeralPoint.slice(1, 33)),
      y: b64urlEncode(ephemeralPoint.slice(33, 65)),
    },
    nonce: b64urlEncode(nonce),
    ciphertext: b64urlEncode(ciphertext),
  };
}

export function openFollowReplyNoble(replyKey, requestId, sealed) {
  if (!sealed || sealed.v !== 1) throw new Error('回包格式无效');
  const key = replyKey instanceof Uint8Array ? replyKey : b64urlDecode(String(replyKey || ''));
  if (key.length !== 32) throw new Error('回包格式无效');
  const nonce = b64urlDecode(String(sealed.nonce || ''));
  if (nonce.length !== 12) throw new Error('回包格式无效');
  const plaintext = gcm(key, nonce, followReplyAad(requestId))
    .decrypt(b64urlDecode(String(sealed.ciphertext || '')));
  return JSON.parse(td.decode(plaintext));
}

export async function sealFollowRequestForComputer(publicKey, request, requestId) {
  if (hasWebCrypto()) return sealFollowRequestWithWebCrypto(publicKey, request, requestId);
  return sealFollowRequestNoble(publicKey, request, requestId);
}

export async function openFollowReply(replyKey, requestId, sealed) {
  if (hasWebCrypto()) return openFollowReplyWithWebCrypto(replyKey, requestId, sealed);
  return openFollowReplyNoble(replyKey, requestId, sealed);
}

async function readJson(response) {
  try {
    return await response.json();
  } catch {
    return {};
  }
}

export async function getComputerKey(serverUrl, options = {}) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs || 8_000);
  try {
    const response = await fetch(new URL('/api/computer/key', serverUrl), {
      cache: 'no-store',
      signal: controller.signal,
    });
    if (!response.ok) return null;
    const data = await readJson(response);
    if (!data?.publicKey) return null;
    assertPublicKey(data.publicKey);
    return data;
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

export async function deliverRoomKey(serverUrl, roomId, ownerToken, wrappedKey, options = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (ownerToken) headers['X-Owner-Token'] = ownerToken;
  if (options.accountToken) headers.Authorization = `Bearer ${options.accountToken}`;
  const response = await fetch(new URL(`/api/rooms/${roomId}/computer-key`, serverUrl), {
    method: 'PUT',
    headers,
    body: JSON.stringify({ wrappedKey }),
    cache: 'no-store',
  });
  const data = await readJson(response);
  if (!response.ok) {
    const error = new Error(data?.error || `HTTP ${response.status}`);
    error.status = response.status;
    error.data = data;
    throw error;
  }
  return data;
}

// Hands the room key to the always-online computer resolver. The key is wrapped
// to the extension's published P-256 key in this browser; the server stores only
// the wrapper. Delivery is best effort: the room page retries when the owner is
// around and the computer is reachable.
export async function deliverRoomKeyToComputer(serverUrl, roomId, roomKey, ownerToken, accountToken = '') {
  if (!roomKey) return { ok: false, error: '房间密钥还没有准备好' };
  const info = await getComputerKey(serverUrl);
  if (!info?.publicKey) return { ok: false, error: '电脑端还没有登记公钥' };

  const send = async (keyId, publicKey) => {
    const wrapped = await wrapRoomKeyForComputer(publicKey, roomKey, roomId);
    await deliverRoomKey(serverUrl, roomId, ownerToken, wrapped, { accountToken });
    return { ok: true, keyId };
  };

  try {
    return await send(info.keyId, info.publicKey);
  } catch (error) {
    // The extension registered a new keypair while this page held the old one.
    // Re-read the key and wrap again, but only if it really changed.
    if (error?.status === 409 && error.data?.error === 'computer_key_changed') {
      const fresh = await getComputerKey(serverUrl);
      if (fresh?.publicKey) return send(fresh.keyId, fresh.publicKey);
    }
    return {
      ok: false,
      error: error?.data?.error || error?.message || String(error),
      status: error?.status || 0,
    };
  }
}

// The computer account home uses this as a read-only dashboard and heartbeat.
export async function requestComputerRooms(serverUrl, computerToken) {
  const response = await fetch(new URL('/api/computer/rooms', serverUrl), {
    headers: { Authorization: `Bearer ${computerToken}` },
    cache: 'no-store',
  });
  const data = await readJson(response);
  if (!response.ok) {
    const error = new Error(data?.error || `HTTP ${response.status}`);
    error.status = response.status;
    throw error;
  }
  return data;
}

// Wraps chrome.runtime.sendMessage in a promise. The extension only accepts
// pairings from origins listed in externally_connectable.
export function pairComputerExtension(extensionId, payload, timeoutMs = 10_000) {
  return new Promise((resolve, reject) => {
    const id = String(extensionId || '').trim();
    if (!/^[a-p]{16,32}$/.test(id)) {
      reject(new Error('扩展 ID 是 16–32 位小写字母'));
      return;
    }
    if (!globalThis.chrome?.runtime?.sendMessage) {
      reject(new Error('这个浏览器不支持扩展配对，请用 Chrome 或 Edge 打开'));
      return;
    }
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error('扩展没有响应，确认已加载并启用'));
    }, timeoutMs);
    try {
      chrome.runtime.sendMessage(id, { type: 'wt-pair', mode: 'computer', ...payload }, (reply) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const lastError = chrome.runtime.lastError;
        if (lastError) {
          reject(new Error(lastError.message || '扩展不在线'));
          return;
        }
        if (reply?.ok) resolve(reply);
        else reject(new Error(reply?.error || '配对被扩展拒绝'));
      });
    } catch (error) {
      settled = true;
      clearTimeout(timer);
      reject(error);
    }
  });
}
