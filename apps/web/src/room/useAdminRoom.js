// Home's data layer: room entry (create / join) plus the admin console that
// pairs the browser extension and manages the computer resolver, every live
// room, and the user roster. Home keeps the public/my-room lists and renders
// whatever this returns.

import { useEffect, useState } from 'react';
import { generateRoomKey, publicRoomKey } from '@wt/shared';
import { AGENT_URL, SERVER_URL } from '../config.js';
import {
  deliverRoomKeyToComputer,
  getComputerKey,
  pairComputerExtension,
  requestComputerRooms,
} from '../computer-key.js';

export function useAdminRoom({ account }) {
  const user = account.user;

  // ── Room entry ───────────────────────────────────────────────────────────

  const [roomId, setRoomId] = useState('');
  const [roomKey, setRoomKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [mode, setMode] = useState('shared');
  const [publicName, setPublicName] = useState('');
  const isPublic = mode === 'public';

  // ── Admin console ────────────────────────────────────────────────────────

  const [extensionId, setExtensionId] = useState(
    () => localStorage.getItem('wt:extensionId') || '',
  );
  const [computerOnline, setComputerOnline] = useState(false);
  const [computerKeyId, setComputerKeyId] = useState('');
  const [adminRooms, setAdminRooms] = useState([]);
  const [adminRoomDestroying, setAdminRoomDestroying] = useState('');
  const [adminRoomDestroyConfirm, setAdminRoomDestroyConfirm] = useState('');
  const [adminUsers, setAdminUsers] = useState([]);
  const [newUsername, setNewUsername] = useState('');
  const [userCreateError, setUserCreateError] = useState('');
  const [userCreateBusy, setUserCreateBusy] = useState(false);
  const [userDeleteBusy, setUserDeleteBusy] = useState('');
  const [userDeleteConfirm, setUserDeleteConfirm] = useState('');
  const [userDeleteError, setUserDeleteError] = useState('');
  const [computerBusy, setComputerBusy] = useState(false);
  const [computerNotice, setComputerNotice] = useState('');
  const [computerError, setComputerError] = useState('');
  const [homeToast, setHomeToast] = useState('');

  useEffect(() => {
    if (!homeToast) return undefined;
    const timer = setTimeout(() => setHomeToast(''), 2400);
    return () => clearTimeout(timer);
  }, [homeToast]);

  // The computer account home is a read-only console: the extension polls
  // /api/computer/rooms as its heartbeat, so this list shows exactly the rooms
  // the resolver is serving and whether it is online.
  useEffect(() => {
    if (!user.isComputer) return undefined;
    let alive = true;
    async function pollComputer() {
      const info = await getComputerKey(SERVER_URL);
      if (!alive) return;
      setComputerOnline(Boolean(info?.online));
      if (info?.keyId) setComputerKeyId(info.keyId);
      try {
        const data = await requestComputerRooms(SERVER_URL, account.token);
        if (!alive) return;
        setComputerKeyId(data?.keyId || info?.keyId || '');
        const [userResponse, roomResponse] = await Promise.all([
          fetch(`${SERVER_URL}/api/admin/users`, {
            headers: { Authorization: `Bearer ${account.token}` },
          }),
          fetch(`${SERVER_URL}/api/admin/rooms`, {
            headers: { Authorization: `Bearer ${account.token}` },
          }),
        ]);
        if (userResponse.ok) {
          const userData = await userResponse.json();
          setAdminUsers(Array.isArray(userData.users) ? userData.users : []);
        }
        if (roomResponse.ok) {
          const roomData = await roomResponse.json();
          setAdminRooms(Array.isArray(roomData.rooms) ? roomData.rooms : []);
        }
        setComputerError('');
      } catch (err) {
        if (alive) setComputerError(err.status === 403 ? '当前账号不是电脑端账号' : `房间状态读取失败：${err.message}`);
      }
    }
    pollComputer();
    const timer = setInterval(pollComputer, 5_000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [user.isComputer, account.token]);

  // ── Admin actions ────────────────────────────────────────────────────────

  async function createManagedUser(event) {
    event.preventDefault();
    const username = newUsername.trim();
    setUserCreateBusy(true);
    setUserCreateError('');
    setHomeToast('正在添加用户…');
    try {
      const response = await fetch(`${SERVER_URL}/api/admin/users`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${account.token}` },
        body: JSON.stringify({ username }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error === 'username_taken' ? '这个用户名已存在' : data.error === 'bad_username' ? '用户名格式不符合要求' : data.error || `HTTP ${response.status}`);
      setAdminUsers(users => [...users, data.user].sort((a, b) => a.username.localeCompare(b.username)));
      setNewUsername('');
      setHomeToast(`已添加用户「${data.user.displayName}」`);
    } catch (err) {
      setUserCreateError(`添加用户失败：${err.message}`);
      setHomeToast(`添加用户失败：${err.message}`);
    } finally {
      setUserCreateBusy(false);
    }
  }

  async function deleteManagedUser(managedUser) {
    setUserDeleteBusy(managedUser.id);
    setUserDeleteError('');
    setHomeToast(`正在删除用户「${managedUser.displayName}」…`);
    try {
      const response = await fetch(`${SERVER_URL}/api/admin/users/${encodeURIComponent(managedUser.id)}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${account.token}` },
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error === 'computer_account' ? '电脑端账号不能删除' : data.error || `HTTP ${response.status}`);
      setAdminUsers(users => users.filter(user => user.id !== managedUser.id));
      setAdminRooms(rooms => rooms.filter(room => room.ownerUserId !== managedUser.id));
      setUserDeleteConfirm('');
      setHomeToast(`已删除用户「${managedUser.displayName}」及其拥有的房间`);
    } catch (err) {
      setUserDeleteError(`删除用户失败：${err.message}`);
      setHomeToast(`删除用户失败：${err.message}`);
    } finally {
      setUserDeleteBusy('');
    }
  }

  async function destroyAdminRoom(roomId) {
    setAdminRoomDestroying(roomId);
    setComputerError('');
    setHomeToast(`正在销毁房间 ${roomId}…`);
    try {
      const response = await fetch(`${SERVER_URL}/api/admin/rooms/${roomId}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${account.token}` },
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
      setAdminRooms(rooms => rooms.filter(room => room.roomId !== roomId));
      setAdminRoomDestroyConfirm('');
      setHomeToast(`房间 ${roomId} 已销毁`);
    } catch (err) {
      setComputerError(`销毁房间失败：${err.message}`);
      setHomeToast(`销毁房间失败：${err.message}`);
    } finally {
      setAdminRoomDestroying('');
    }
  }

  async function pairComputer() {
    setComputerBusy(true);
    setComputerNotice('');
    setComputerError('');
    setHomeToast('正在连接电脑端扩展…');
    try {
      await pairComputerExtension(extensionId, {
        serverUrl: SERVER_URL,
        agentUrl: AGENT_URL,
        computerToken: account.token,
      });
      localStorage.setItem('wt:extensionId', extensionId.trim());
      setComputerNotice('已连接。扩展会保持在线，自动服务所有房间。');
      setHomeToast('电脑端扩展已连接');
    } catch (err) {
      setComputerError(`配对失败：${err.message}`);
      setHomeToast(`配对失败：${err.message}`);
    } finally {
      setComputerBusy(false);
    }
  }

  // ── Room entry actions ───────────────────────────────────────────────────

  async function createRoom(options) {
    // The stage entry forces a solo room regardless of the picker above it.
    const stage = options?.stage === true;
    const roomMode = stage ? 'solo' : mode;
    const roomIsPublic = roomMode === 'public';
    setBusy(true);
    setError('');
    try {
      const response = await fetch(`${SERVER_URL}/api/rooms`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${account.token}`,
        },
        body: JSON.stringify({
          mode: roomMode,
          ...(roomIsPublic ? { name: publicName.trim() } : {}),
        }),
      });
      if (!response.ok) {
        throw new Error(response.status === 401 ? '登录已失效，请重新登录' : `HTTP ${response.status}`);
      }
      const data = await response.json();
      // The owner token is the only proof of ownership. Keep it in this
      // browser so the room can be renamed or destroyed after a reload.
      if (data.ownerToken) {
        localStorage.setItem(`wt:owner:${data.roomId}`, data.ownerToken);
      }
      const key = roomIsPublic ? publicRoomKey(data.roomId) : generateRoomKey();
      // Room keys live only in this tab (sessionStorage) and, for private
      // rooms, in the invite-link fragment. They are never written to
      // localStorage: a long-lived cache would let a reused room id decrypt
      // into a stale, wrong key and silently fail.
      sessionStorage.setItem(`wt:key:${data.roomId}`, key);
      // Hand the key to the always-online computer before leaving for the
      // room. This is best effort; the room page retries if it fails.
      if (!user.isComputer) {
        const delivery = await deliverRoomKeyToComputer(
          SERVER_URL,
          data.roomId,
          key,
          data.ownerToken || '',
          account.token,
        );
        if (!delivery.ok) {
          sessionStorage.setItem(
            `wt:computer-pending:${data.roomId}`,
            delivery.error || 'pending',
          );
        }
      }
      if (stage) {
        location.href = `/s/${data.roomId}#k=${key}`;
      } else {
        location.href = roomIsPublic
          ? `/r/${data.roomId}`
          : `/r/${data.roomId}#k=${key}`;
      }
    } catch (err) {
      setError(`创建失败：${err.message}`);
      setBusy(false);
    }
  }

  function joinRoom(event) {
    event.preventDefault();
    const id = roomId.trim().toUpperCase();
    if (!/^[A-Z0-9]{6}$/.test(id)) {
      setError('房间号是 6 位字母数字');
      return;
    }
    const key = roomKey.trim();
    if (key) sessionStorage.setItem(`wt:key:${id}`, key);
    else sessionStorage.removeItem(`wt:key:${id}`);
    // A public room derives its key from the room ID on the room page; a
    // private room without a key will ask for one there.
    location.href = `/r/${id}`;
  }

  function joinPublic(room) {
    sessionStorage.removeItem(`wt:key:${room.roomId}`);
    location.href = `/r/${room.roomId}`;
  }

  return {
    // Room entry
    roomId,
    setRoomId,
    roomKey,
    setRoomKey,
    busy,
    error,
    mode,
    setMode,
    publicName,
    setPublicName,
    isPublic,
    createRoom,
    joinRoom,
    joinPublic,

    // Admin console
    extensionId,
    setExtensionId,
    computerOnline,
    computerKeyId,
    adminRooms,
    adminRoomDestroying,
    adminRoomDestroyConfirm,
    setAdminRoomDestroyConfirm,
    adminUsers,
    newUsername,
    setNewUsername,
    userCreateError,
    userCreateBusy,
    userDeleteBusy,
    userDeleteConfirm,
    setUserDeleteConfirm,
    userDeleteError,
    computerBusy,
    computerNotice,
    computerError,
    createManagedUser,
    deleteManagedUser,
    destroyAdminRoom,
    pairComputer,

    // Toast shared by every action above
    homeToast,
    setHomeToast,
  };
}
