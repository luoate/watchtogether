import { generateRoomKey, randomBytes, randomToken } from '@wt/shared';
import { SERVER_URL } from './config.js';
import { getComputerKey, wrapRoomKeyForComputer } from './computer-key.js';

export const pendingInviteKey = userId => 'wt:pending-invite:' + userId;

export function readPendingInvite(userId) {
  try {
    const value = JSON.parse(sessionStorage.getItem(pendingInviteKey(userId)));
    if (/^[A-Za-z0-9_-]{32,64}$/.test(value?.id) && /^[A-Z0-9]{6}$/.test(value.roomId)
      && /^[A-Za-z0-9_-]{43}$/.test(value.key)) return value;
  } catch { /* A missing or stale draft starts a fresh invite. */ }
  return null;
}

export function newInvite() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const roomId = Array.from(randomBytes(6), byte => alphabet[byte % alphabet.length]).join('');
  return { id: randomToken(24), roomId, key: generateRoomKey() };
}

export async function invitationAPI(account, id, { method = 'GET', accept = false, body, signal } = {}) {
  const response = await fetch(new URL('/api/invitations/' + id + (accept ? '/accept' : ''), SERVER_URL), {
    method, cache: 'no-store', signal,
    headers: { Authorization: 'Bearer ' + account.token, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const data = await response.json();
  if (!response.ok) {
    const message = response.status === 404 || response.status === 410 ? '邀请已过期，请让朋友重新邀请。'
      : response.status === 401 ? '登录已失效，请重新登录。' : '邀请请求失败，请重试。';
    throw Object.assign(new Error(message), { status: response.status, code: data.error });
  }
  return data;
}

export function enterInvitation(invite) {
  sessionStorage.setItem('wt:key:' + invite.roomId, invite.key);
  location.replace('/s/' + invite.roomId + '#k=' + encodeURIComponent(invite.key));
}

export async function prepareInvitation(invite) {
  const info = await getComputerKey(SERVER_URL, { timeoutMs: 2500 });
  if (!info?.publicKey) return invite;
  return { ...invite, wrappedKey: await wrapRoomKeyForComputer(info.publicKey, invite.key, invite.roomId) };
}
