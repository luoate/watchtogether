// Personal library envelope shared by the Worker, the Node development server
// and the browser. Favorites and keyword shortcuts are encrypted on the client,
// so every layer only agrees on what a valid opaque record looks like: the
// server never receives the key or the plaintext.
export const LIBRARY_KINDS = Object.freeze(['favorites', 'topics', 'seen', 'follows', 'followfeed']);
const KIND_SET = new Set(LIBRARY_KINDS);

// A full shelf of 300 favorites compresses far below this. The cap keeps one
// account from filling D1 while leaving plenty of room for long saved videos.
export const LIBRARY_CIPHERTEXT_MAX = 700_000;
export const LIBRARY_BODY_MAX_BYTES = 1024 * 1024;

const B64URL = /^[A-Za-z0-9_-]+$/;

export function isLibraryKind(value) {
  return KIND_SET.has(value);
}

function bytesLength(value) {
  if (typeof value !== 'string' || !value || !B64URL.test(value)) return -1;
  const padded = value.replace(/-/g, '+').replace(/_/g, '/');
  try {
    return atob(padded + '='.repeat((4 - (padded.length % 4)) % 4)).length;
  } catch {
    return -1;
  }
}

// Returns a normalized payload or null. Accepts { v, iv, ct, zip? } where iv is
// a 12-byte base64url nonce and zip is an optional 'gzip' marker for the
// compressed plaintext inside ct.
export function cleanLibraryPayload(input) {
  if (!input || typeof input !== 'object' || input.v !== 1) return null;
  if (bytesLength(input.iv) !== 12) return null;
  if (typeof input.ct !== 'string' || !B64URL.test(input.ct)) return null;
  if (input.ct.length < 16 || input.ct.length > LIBRARY_CIPHERTEXT_MAX) return null;
  const payload = { v: 1, iv: input.iv, ct: input.ct };
  if (input.zip !== undefined) {
    if (input.zip !== 'gzip') return null;
    payload.zip = 'gzip';
  }
  return payload;
}
