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
    // Admin rights belong to the token, not the account: only the admin entry
    // issues one. publicUser is called with the token's view of the user.
    isAdmin: Boolean(user.isAdmin),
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
  if (!isValidUsername(username)) return { error: 'bad_username' };
  // The resolver identity and the reserved admin name are not self-service
  // logins: the admin entry issues an admin token tied to the computer account,
  // and nobody may claim the computer's identity from the normal form.
  if (isComputerUsername(username) || username.toLowerCase() === 'admin') {
    return { error: 'account_not_found' };
  }
  const user = getOrCreateUser(username);
  const token = randomBytes(24).toString('base64url');
  sessions.set(token, { userId: user.id, createdAt: Date.now() });
  return { user: publicUser(user), token };
}

// The fixed admin entry in the web client signs in as admin/admin and gets a
// token for the reserved computer account, which is the only resolver and the
// only account that may read the admin API.
export function loginAdmin() {
  const token = randomBytes(24).toString('base64url');
  sessions.set(token, { userId: computer.id, createdAt: Date.now(), isAdmin: true });
  return { user: publicUser({ ...computer, isAdmin: true }), token };
}

export function userForToken(token) {
  if (typeof token !== 'string' || token.length < 16 || token.length > 128) return null;
  const session = sessions.get(token);
  if (!session) return null;
  if (Date.now() - session.createdAt > SESSION_MAX_AGE_MS) {
    sessions.delete(token);
    return null;
  }
  const user = usersById.get(session.userId) || null;
  if (!user || !session.isAdmin) return user;
  return { ...user, isAdmin: true };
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

// ── Admin user roster ───────────────────────────────────────────────────────
// Accounts here are display identities, so "managing" a user is provisioning a
// name and removing it. The computer account is fixed and never listed.

export function userById(id) {
  return usersById.get(String(id || '')) || null;
}

export function listManagedUsers() {
  return [...usersById.values()]
    .filter(user => !user.isComputer)
    .sort((a, b) => a.username.localeCompare(b.username))
    .map(({ id, username, displayName, createdAt }) => ({ id, username, displayName, createdAt }));
}

export function createManagedUser(rawUsername) {
  const username = cleanUsername(rawUsername);
  if (!isValidUsername(username) || isComputerUsername(username) || username.toLowerCase() === 'admin') {
    return { error: 'bad_username' };
  }
  if (usersByName.has(username.toLowerCase())) return { error: 'username_taken' };
  const user = getOrCreateUser(username);
  return {
    user: {
      id: user.id,
      username: user.username,
      displayName: user.displayName,
      createdAt: user.createdAt,
    },
  };
}

export function deleteManagedUser(id) {
  const user = usersById.get(String(id || ''));
  if (!user) return { error: 'account_not_found' };
  if (user.isComputer) return { error: 'computer_account' };
  for (const [token, session] of sessions) {
    if (session.userId === user.id) sessions.delete(token);
  }
  usersById.delete(user.id);
  usersByName.delete(user.username.toLowerCase());
  return { user };
}
