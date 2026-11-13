// Verifies that the LAN-HTTP cipher fallback produces the same envelope
// format as the Web Crypto path used by localhost, the extension, and Node.
import {
  b64urlDecode,
  b64urlEncode,
  createCipher as createWebCryptoCipher,
  generateRoomKey,
} from '@wt/shared';
import { createNobleCipher } from '../apps/web/src/crypto.js';

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

const roomId = 'ABC234';
const roomKey = generateRoomKey();
const webCrypto = await createWebCryptoCipher(roomKey, roomId);
const fallback = createNobleCipher(roomKey, roomId);
const event = { type: 'chat', text: 'LAN HTTP fallback', nested: { ok: true } };

const fromFallback = await fallback.seal('c-lan', 7, event);
assert(fromFallback.v === 1, 'wrong envelope version');
assert(fromFallback.roomId === roomId, 'wrong room id');
assert(fromFallback.senderId === 'c-lan', 'wrong sender id');
assert(Number.isInteger(fromFallback.clientSeq), 'missing client seq');
const openedByWebCrypto = await webCrypto.open(fromFallback);
assert(JSON.stringify(openedByWebCrypto) === JSON.stringify(event), 'Web Crypto could not open fallback envelope');

const fromWebCrypto = await webCrypto.seal('c-web', 8, event);
const openedByFallback = await fallback.open(fromWebCrypto);
assert(JSON.stringify(openedByFallback) === JSON.stringify(event), 'fallback could not open Web Crypto envelope');

const otherRoom = createNobleCipher(roomKey, 'XYZ789');
let crossRoomRejected = false;
try {
  await otherRoom.open(fromWebCrypto);
} catch {
  crossRoomRejected = true;
}
assert(crossRoomRejected, 'cipher accepted an envelope from another room');

const tamperedBytes = b64urlDecode(fromFallback.ciphertext);
tamperedBytes[0] ^= 1;
const tampered = {
  ...fromFallback,
  ciphertext: b64urlEncode(tamperedBytes),
};
let tamperRejected = false;
try {
  await webCrypto.open(tampered);
} catch {
  tamperRejected = true;
}
assert(tamperRejected, 'GCM accepted a tampered ciphertext');

let shortKeyRejected = false;
try {
  createNobleCipher(b64urlEncode(new Uint8Array(31)), roomId);
} catch (error) {
  shortKeyRejected = /32 bytes/.test(error.message);
}
assert(shortKeyRejected, 'short room key was accepted');

console.log('[ok] LAN fallback and Web Crypto produce interoperable envelopes');
console.log('[ok] cross-room, tampered ciphertext, and short keys are rejected');
