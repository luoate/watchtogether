// Verifies that the LAN-HTTP cipher fallback produces the same envelope
// format as the Web Crypto path used by localhost, the extension, and Node.
import {
  b64urlDecode,
  b64urlEncode,
  computerKeyId,
  createCipher as createWebCryptoCipher,
  generateComputerKeyPair,
  generateRoomKey,
  unwrapRoomKey,
  validateWrappedRoomKey,
  wrapRoomKey,
} from '@wt/shared';
import { createNobleCipher } from '../apps/web/src/crypto.js';
import {
  computerKeyIdNoble,
  unwrapRoomKeyNoble,
  wrapRoomKeyNoble,
} from '../apps/web/src/computer-key.js';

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

// The always-online computer resolver receives the room key as a P-256 ECDH
// wrapper. Web Crypto (localhost/HTTPS/extension) and the LAN noble fallback
// must produce wrappers each other can open.
const computerRoom = 'CMP234';
const computerKey = generateRoomKey();
const pair = await generateComputerKeyPair();
const webKeyId = await computerKeyId(pair.publicKey);
const nobleKeyId = computerKeyIdNoble(pair.publicKey);
assert(webKeyId === nobleKeyId, 'computer key ids differ between implementations');

const wrappedByWeb = await wrapRoomKey(pair.publicKey, computerKey, computerRoom);
validateWrappedRoomKey(wrappedByWeb);
assert(wrappedByWeb.keyId === webKeyId, 'wrapper carries the wrong key id');
assert((await unwrapRoomKey(pair.privateKey, computerRoom, wrappedByWeb)) === computerKey,
  'Web Crypto could not open its own wrapper');
assert(unwrapRoomKeyNoble(pair.privateKey, computerRoom, wrappedByWeb) === computerKey,
  'noble could not open a Web Crypto wrapper');

const wrappedByNoble = wrapRoomKeyNoble(pair.publicKey, computerKey, computerRoom);
validateWrappedRoomKey(wrappedByNoble);
assert((await unwrapRoomKey(pair.privateKey, computerRoom, wrappedByNoble)) === computerKey,
  'Web Crypto could not open a noble wrapper');
assert(unwrapRoomKeyNoble(pair.privateKey, computerRoom, wrappedByNoble) === computerKey,
  'noble could not open its own wrapper');

let wrongRoomRejected = false;
try {
  await unwrapRoomKey(pair.privateKey, 'DIF234', wrappedByWeb);
} catch {
  wrongRoomRejected = true;
}
assert(wrongRoomRejected, 'wrapper opened under another room id');

const otherPair = await generateComputerKeyPair();
let wrongKeyRejected = false;
try {
  await unwrapRoomKey(otherPair.privateKey, computerRoom, wrappedByWeb);
} catch (error) {
  wrongKeyRejected = /another computer key|tag|operation/i.test(error.message);
}
assert(wrongKeyRejected, 'wrapper opened with another computer key');

const tamperedWrapper = {
  ...wrappedByWeb,
  ciphertext: b64urlEncode((() => {
    const bytes = b64urlDecode(wrappedByWeb.ciphertext);
    bytes[0] ^= 1;
    return bytes;
  })()),
};
let tamperedWrapperRejected = false;
try {
  await unwrapRoomKey(pair.privateKey, computerRoom, tamperedWrapper);
} catch {
  tamperedWrapperRejected = true;
}
assert(tamperedWrapperRejected, 'wrapper accepted a tampered ciphertext');

let shortWrapperRejected = false;
try {
  validateWrappedRoomKey({ ...wrappedByWeb, ciphertext: b64urlEncode(new Uint8Array(47)) });
} catch {
  shortWrapperRejected = true;
}
assert(shortWrapperRejected, 'wrapper accepted a short ciphertext');

console.log('[ok] computer key ids match and wrappers round-trip across Web Crypto and noble');
console.log('[ok] stale, cross-room, and tampered wrappers are rejected');
