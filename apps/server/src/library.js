// In-memory personal library for the Node development server. The production
// Worker stores the same records in D1 (user_library); both only ever hold the
// browser-encrypted payload, never the plaintext or the key.
import { cleanLibraryPayload, isLibraryKind } from '@wt/shared';

const records = new Map(); // userId -> Map<kind, { payload, updatedAt }>

export function listLibrary(userId) {
  const items = {};
  const stored = records.get(userId);
  if (!stored) return items;
  for (const [kind, entry] of stored) {
    items[kind] = { payload: entry.payload, updatedAt: entry.updatedAt };
  }
  return items;
}

export function saveLibrary(userId, kind, input) {
  if (!isLibraryKind(kind)) return { error: 'bad_library_kind' };
  const payload = cleanLibraryPayload(input);
  if (!payload) return { error: 'bad_library_payload' };
  let stored = records.get(userId);
  if (!stored) {
    stored = new Map();
    records.set(userId, stored);
  }
  const updatedAt = Date.now();
  stored.set(kind, { payload, updatedAt });
  return { kind, updatedAt };
}
