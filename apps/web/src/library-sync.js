// Account-wide personal library.
//
// Favorites and keyword shortcuts are sealed in the browser and stored per
// account. The key is built into the app (derived from the fixed passphrase
// "123"), so every device can read the records without a manual unlock step.
//
// This is deliberately obfuscation, not confidentiality: anyone who reads the
// frontend bundle or this file can derive the same key. It keeps the D1 rows
// unreadable at a glance (and in dumps or dashboards) while preserving the
// convenience of username-only accounts. The AES-GCM layer with AAD still
// catches accidental cross-account or cross-kind mixups.
//
// Wire format: { v: 1, iv, ct, zip? }. The plaintext is JSON, gzip-compressed
// when that makes it smaller. The AAD binds the record to the account and kind.
import {
  b64urlDecode,
  b64urlEncode,
  randomBytes,
} from '@wt/shared';
import { gcm } from '@noble/ciphers/aes.js';
import { sha256 } from '@noble/hashes/sha2.js';

const META_PREFIX = 'wt:library-meta:v1:';
const FIXED_PASSPHRASE = '123';
const te = new TextEncoder();
const td = new TextDecoder();

// Must match LIBRARY_CIPHERTEXT_MAX in packages/shared/src/library.js.
const LIBRARY_CT_MAX = 700_000;

const LIBRARY_KEY = sha256(te.encode(`wt-library-fixed-v1|${FIXED_PASSPHRASE}`));

function metaStorage(userId) {
  return `${META_PREFIX}${userId}`;
}

export function loadLibraryMeta(userId) {
  try {
    const parsed = JSON.parse(localStorage.getItem(metaStorage(userId)) || '{}');
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

export function saveLibraryMeta(userId, meta) {
  try {
    localStorage.setItem(metaStorage(userId), JSON.stringify(meta || {}));
    return true;
  } catch {
    return false;
  }
}

function aad(userId, kind) {
  return te.encode(`wt-library-v1|${userId}|${kind}`);
}

async function gzip(bytes) {
  if (typeof CompressionStream !== 'function') return null;
  try {
    const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('gzip'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  } catch {
    return null;
  }
}

async function gunzip(bytes) {
  if (typeof DecompressionStream !== 'function') throw new Error('gzip_unavailable');
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

export async function sealLibrary(userId, kind, value) {
  const plain = te.encode(JSON.stringify(value));
  const packed = await gzip(plain);
  const useGzip = Boolean(packed && packed.length < plain.length);
  const bytes = useGzip ? packed : plain;
  const iv = randomBytes(12);
  const ct = gcm(LIBRARY_KEY, iv, aad(userId, kind)).encrypt(bytes);
  return {
    v: 1,
    iv: b64urlEncode(iv),
    ct: b64urlEncode(ct),
    ...(useGzip ? { zip: 'gzip' } : {}),
  };
}

export async function openLibrary(userId, kind, payload) {
  if (!payload || typeof payload !== 'object' || payload.v !== 1) throw new Error('bad_payload');
  const iv = b64urlDecode(String(payload.iv || ''));
  if (iv.length !== 12) throw new Error('bad_payload');
  let bytes = gcm(LIBRARY_KEY, iv, aad(userId, kind))
    .decrypt(b64urlDecode(String(payload.ct || '')));
  if (payload.zip === 'gzip') bytes = await gunzip(bytes);
  return JSON.parse(td.decode(bytes));
}

export function libraryPayloadFits(payload) {
  return Boolean(payload && typeof payload.ct === 'string' && payload.ct.length <= LIBRARY_CT_MAX);
}

export async function fetchLibrary(serverUrl, token) {
  const response = await fetch(`${serverUrl}/api/me/library`, {
    headers: { Authorization: `Bearer ${token}` },
    cache: 'no-store',
  });
  if (response.status === 401) throw new Error('auth_required');
  if (!response.ok) throw new Error(`library_get_${response.status}`);
  const data = await response.json();
  return data && typeof data.items === 'object' && data.items ? data.items : {};
}

export async function pushLibrary(serverUrl, token, kind, payload) {
  if (!libraryPayloadFits(payload)) throw new Error('library_too_large');
  const response = await fetch(`${serverUrl}/api/me/library`, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ kind, payload }),
  });
  if (response.status === 401) throw new Error('auth_required');
  if (response.status === 413) throw new Error('library_too_large');
  if (!response.ok) throw new Error(`library_put_${response.status}`);
  const data = await response.json();
  return Number(data.updatedAt) || 0;
}
