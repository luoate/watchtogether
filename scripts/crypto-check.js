// Verifies that the LAN-HTTP cipher fallback produces the same envelope
// format as the Web Crypto path used by localhost, the extension, and Node.
import {
  b64urlDecode,
  b64urlEncode,
  computerKeyId,
  createCipher as createWebCryptoCipher,
  generateComputerKeyPair,
  generateRoomKey,
  openFollowRequest,
  randomBytes,
  sealFollowReply,
  unwrapRoomKey,
  validateWrappedRoomKey,
  wrapRoomKey,
} from '@wt/shared';
import { createNobleCipher } from '../apps/web/src/crypto.js';
import {
  computerKeyIdNoble,
  openFollowReplyNoble,
  sealFollowRequestNoble,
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

// Both engines retain the exact history shape and enforce channel separation.
async function rejects(task, message) {
  let rejected = false;
  try { await task(); } catch { rejected = true; }
  assert(rejected, message);
}
for (const sealing of [webCrypto, fallback]) {
  const history = await sealing.seal('legacy', 9, event);
  assert(JSON.stringify(Object.keys(history)) === JSON.stringify([
    'v', 'roomId', 'senderId', 'clientSeq', 'nonce', 'ciphertext',
  ]), 'history wire format changed');
  for (const slot of ['status', 'request', 'response']) {
    const options = { channel: 'signal', slot, sessionId: 'session-a' };
    const signal = await sealing.seal('signal-client', 10, event, options);
    for (const opening of [webCrypto, fallback]) {
      assert(JSON.stringify(await opening.open(history)) === JSON.stringify(event), 'history compatibility failed');
      assert(JSON.stringify(await opening.open(signal, { channel: 'signal' })) === JSON.stringify(event), 'signal interoperability failed');
      await rejects(() => opening.open(signal), 'default history open accepted a signal');
      await rejects(() => opening.open(history, { channel: 'signal' }), 'signal open accepted history');
      await rejects(() => opening.open({ ...history, ...options }, { channel: 'signal' }), 'history relabeled as signal accepted');
      const stripped = { ...signal };
      delete stripped.channel; delete stripped.slot; delete stripped.sessionId;
      await rejects(() => opening.open(stripped), 'signal relabeled as history accepted');
      for (const change of [
        { slot: slot === 'status' ? 'request' : 'status' },
        { sessionId: 'session-b' }, { sessionId: '' }, { slot: 'invalid' },
        { channel: 'history' }, { senderId: 'other' }, { clientSeq: 11 },
      ]) await rejects(() => opening.open({ ...signal, ...change }, { channel: 'signal' }), 'tampered signal metadata accepted');
      await rejects(() => opening.open(signal, { ...options, sessionId: 'other' }), 'expected session mismatch accepted');
      await rejects(() => opening.open(signal, { ...options, slot: 'invalid' }), 'expected slot mismatch accepted');
    }
  }
  for (const options of [{ channel: 'signal' }, { channel: 'signal', slot: 'status', sessionId: '' }]) {
    await rejects(() => sealing.seal('client', 1, event, options), 'invalid signal metadata sealed');
  }
}
console.log('[ok] history compatibility and signal AAD/channel isolation across both engines');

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

// A phone on plain HTTP (noble) seals its follow request and opens the
// extension's Web Crypto reply. The extension opens the noble request.
const followPair = await generateComputerKeyPair();
const followRequestId = 'f-cryptocheck';
const followReplyKey = randomBytes(32);
const followRequest = {
  v: 1,
  requestId: followRequestId,
  handles: ['alice', 'bob'],
  replyKey: b64urlEncode(followReplyKey),
};
const followSealedByNoble = sealFollowRequestNoble(followPair.publicKey, followRequest, followRequestId);
const followOpenedByWeb = await openFollowRequest(followPair.privateKey, followRequestId, followSealedByNoble);
assert(followOpenedByWeb.handles.join(',') === 'alice,bob', 'Web Crypto could not open a noble follow request');

const followReply = await sealFollowReply(followReplyKey, followRequestId, {
  v: 1,
  requestId: followRequestId,
  fetchedAt: 1,
  groups: [],
});
const followReplyOpenedByNoble = openFollowReplyNoble(followReplyKey, followRequestId, followReply);
assert(followReplyOpenedByNoble.fetchedAt === 1, 'noble could not open a Web Crypto follow reply');

let followReplyMismatchRejected = false;
try {
  openFollowReplyNoble(followReplyKey, 'f-other1234', followReply);
} catch {
  followReplyMismatchRejected = true;
}
assert(followReplyMismatchRejected, 'a follow reply opened under another request id');
console.log('[ok] follow request/reply round-trip across Web Crypto and noble');
