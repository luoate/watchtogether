// Username-only accounts for the Node server. This is a display identity, not
// an authentication mechanism: there are no passwords by design, so anyone can
// claim any username. Private rooms remain protected by the room key in the
// URL fragment. Accounts exist so rooms belong to someone, the preset computer
// account is the only resolver, and a restart-scoped session can be revoked.
import { createHash, randomBytes } from 'node:crypto';
import {
  COMPUTER_DISPLAY_NAME,
  COMPUTER_USER_ID,
  COMPUTER_USERNAME,
  cleanUsername,
  isComputerUsername,
  isValidUsername,
  normalizeAgentSettings,
} from '@wt/shared';

const SESSION_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

const usersById = new Map();
const usersByName = new Map();
const sessions = new Map();

// Must match computerKeyId() in @wt/shared and the web noble fallback.
function computerKeyId(publicKey) {
  return createHash('sha256')
    .update(`P-256|${publicKey.x}|${publicKey.y}`)
    .digest('base64url')
    .slice(0, 22);
}

function makeUser({ id, username, displayName, isComputer = false }) {
  return {
    id,
    username,
    displayName,
    isComputer,
    createdAt: Date.now(),
    publicKey: null,
    publicKeyId: '',
    lastSeenAt: 0,
  };
}

// Preset by request: the computer account has no password either.
const computer = makeUser({
  id: COMPUTER_USER_ID,
  username: COMPUTER_USERNAME,
  displayName: COMPUTER_DISPLAY_NAME,
  isComputer: true,
});
usersById.set(computer.id, computer);
usersByName.set(COMPUTER_USERNAME, computer);

export function publicUser(user) {
  if (!user) return null;
  return {
    id: user.id,
    username: user.username,
    displayName: user.displayName,
    isComputer: user.isComputer,
  };
}

function getOrCreateUser(username) {
  const key = username.toLowerCase();
  const existing = usersByName.get(key);
  if (existing) return existing;
  const user = makeUser({
    id: `u-${randomBytes(8).toString('base64url')}`,
    username,
    displayName: username,
  });
  usersByName.set(key, user);
  usersById.set(user.id, user);
  return user;
}

export function loginUser(rawUsername) {
  const username = cleanUsername(rawUsername);
  if (!isValidUsername(username)) return null;
  const user = isComputerUsername(username) ? computer : getOrCreateUser(username);
  const token = randomBytes(24).toString('base64url');
  sessions.set(token, { userId: user.id, createdAt: Date.now() });
  return { user: publicUser(user), token };
}

export function userForToken(token) {
  if (typeof token !== 'string' || token.length < 16 || token.length > 128) return null;
  const session = sessions.get(token);
  if (!session) return null;
  if (Date.now() - session.createdAt > SESSION_MAX_AGE_MS) {
    sessions.delete(token);
    return null;
  }
  return usersById.get(session.userId) || null;
}

const COMPUTER_ONLINE_MS = 60_000;

export function computerUser() {
  return computer;
}

export function setComputerPublicKey(publicKey) {
  computer.publicKey = {
    kty: 'EC',
    crv: 'P-256',
    x: publicKey.x,
    y: publicKey.y,
  };
  computer.publicKeyId = computerKeyId(computer.publicKey);
  computer.lastSeenAt = Date.now();
  return computer.publicKeyId;
}

export function touchComputer() {
  computer.lastSeenAt = Date.now();
}

export function computerKeyInfo() {
  const seen = computer.lastSeenAt || 0;
  return {
    publicKey: computer.publicKey,
    keyId: computer.publicKeyId || '',
    online: Boolean(computer.publicKey) && Date.now() - seen < COMPUTER_ONLINE_MS,
    lastSeenAt: seen,
  };
}

// The Node server keeps accounts and rooms in memory, so this mirror has the
// same lifetime as the development process. The Sites Worker stores the same
// normalized settings in D1 and is the persistent source of truth.
let computerSettings = normalizeAgentSettings();

export function getComputerSettings() {
  return normalizeAgentSettings(computerSettings);
}

export function setComputerSettings(input) {
  computerSettings = normalizeAgentSettings(input);
  return getComputerSettings();
}
