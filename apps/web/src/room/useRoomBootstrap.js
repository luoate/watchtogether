import { useEffect, useRef, useState } from 'react';
import { publicRoomKey } from '@wt/shared';
import { SERVER_URL } from '../config.js';
import { createCipher } from '../crypto.js';
import { deliverRoomKeyToComputer, getComputerKey } from '../computer-key.js';
import { keyFromHash } from '../utils/room-url.js';

// Owns room key setup, cipher creation, room metadata fetch, owner room-key
// delivery to the computer account, invite sharing, and room management.
export function useRoomBootstrap({
  roomId, localSolo,
  account,
  user,
  cipherRef,
  setStatus,
  onRoomClosed,
}) {
  const [roomKey, setRoomKey] = useState(() => {
    if (localSolo) return '';
    const fromHash = keyFromHash();
    if (fromHash) sessionStorage.setItem(`wt:key:${roomId}`, fromHash);
    // Explicitly do not fall back to localStorage: older builds cached room
    // keys there, but a reused room id could revive a stale key. A private
    // room re-unlocks via its invite-link fragment.
    return fromHash
      || sessionStorage.getItem(`wt:key:${roomId}`)
      || '';
  });
  const [manualKey, setManualKey] = useState('');
  const [keyReady, setKeyReady] = useState(false);
  const [keyError, setKeyError] = useState('');
  const [roomInfo, setRoomInfo] = useState(() => localSolo ? { mode: 'solo', ownerUserId: user.id } : null);
  const [roomInfoState, setRoomInfoState] = useState(localSolo ? 'ready' : 'loading');
  const [roomInfoRetry, setRoomInfoRetry] = useState(0);

  const [ownerToken, setOwnerToken] = useState(
    () => localStorage.getItem(`wt:owner:${roomId}`) || '',
  );
  const [manageName, setManageName] = useState('');
  const [manageBusy, setManageBusy] = useState(false);
  const [manageError, setManageError] = useState('');
  const [confirmDestroy, setConfirmDestroy] = useState(false);
  const [computerDelivery, setComputerDelivery] = useState('');

  const isPublicRoom = roomInfo?.visibility === 'public';
  const isSoloRoom = roomInfo?.mode === 'solo';
  const soloRoomRef = useRef(true);
  soloRoomRef.current = !roomInfo || isSoloRoom;

  useEffect(() => {
    if (roomInfoState !== 'ready') return;
    setManageName(roomInfo?.name || '');
  }, [roomInfoState, roomInfo?.name]);

  useEffect(() => {
    if (keyFromHash()) {
      history.replaceState(null, '', location.pathname + location.search);
    }
    // One-time migration: older builds cached room keys in localStorage under
    // wt:key:*/wt:solo-key:*. They are gone now — a reused room id could
    // otherwise revive a stale key. Sweep them once so the hazard never
    // survives an upgrade. Nothing writes these namespaces to localStorage
    // anymore.
    try {
      const stale = [];
      for (let index = 0; index < localStorage.length; index += 1) {
        const keyName = localStorage.key(index);
        if (keyName && (keyName.startsWith('wt:key:') || keyName.startsWith('wt:solo-key:'))) {
          stale.push(keyName);
        }
      }
      for (const keyName of stale) localStorage.removeItem(keyName);
    } catch {
      // localStorage may be unavailable; the reads below also ignore it.
    }
  }, []);

  // Public rooms have no secret link: the key is derived from the room number.
  // Ask the server whether this room is public before demanding a key.
  useEffect(() => {
    if (localSolo) return;
    let alive = true;
    setRoomInfoState('loading');
    fetch(`${SERVER_URL}/api/rooms/${roomId}`)
      .then((response) => (response.ok ? response.json() : null))
      .then((data) => {
        if (!alive) return;
        if (!data) {
          setRoomInfoState('error');
          return;
        }
        setRoomInfo(data);
        setRoomInfoState('ready');
        if (data.visibility === 'public') {
          // Always derive and overwrite: a stale key from sessionStorage (for
          // example a room id reused after deletion) would silently fail to
          // decrypt a public room.
          const key = publicRoomKey(roomId);
          sessionStorage.setItem(`wt:key:${roomId}`, key);
          setRoomKey(key);
        }
      })
      .catch(() => {
        if (alive) setRoomInfoState('error');
      });
    return () => {
      alive = false;
    };
  }, [roomId, roomInfoRetry, localSolo]);

  // The room owner re-delivers the room key whenever the computer's current
  // keypair differs from the one this room remembers. That covers a fresh
  // room, an extension reinstall, and a computer that was offline at creation.
  const computerDeliveryBusyRef = useRef(false);
  useEffect(() => {
    if ((!ownerToken && roomInfo?.ownerUserId !== user.id) || !roomKey || roomInfoState !== 'ready' || user.isComputer) {
      return undefined;
    }
    let alive = true;
    (async () => {
      const info = await getComputerKey(SERVER_URL);
      if (!alive) return;
      if (!info?.publicKey) {
        setComputerDelivery('电脑端还没有登记公钥');
        return;
      }
      if (info.keyId === (roomInfo?.computerKeyId || '')) {
        sessionStorage.removeItem(`wt:computer-pending:${roomId}`);
        setComputerDelivery('ready');
        return;
      }
      if (computerDeliveryBusyRef.current) return;
      computerDeliveryBusyRef.current = true;
      setComputerDelivery('delivering');
      try {
        const result = await deliverRoomKeyToComputer(SERVER_URL, roomId, roomKey, ownerToken, account.token);
        if (!alive) return;
        if (result.ok) {
          sessionStorage.removeItem(`wt:computer-pending:${roomId}`);
          setComputerDelivery('ready');
          setRoomInfoRetry((value) => value + 1);
        } else {
          setComputerDelivery(result.error || '交付失败');
        }
      } finally {
        computerDeliveryBusyRef.current = false;
      }
    })();
    return () => {
      alive = false;
    };
  }, [
    ownerToken,
    roomKey,
    roomInfoState,
    roomInfo?.computerKeyId,
    roomInfo?.ownerUserId, user.id,
    roomId,
    account.token,
    user.isComputer,
  ]);

  useEffect(() => {
    let alive = true;
    if (!roomKey) return undefined;
    setKeyError('');
    createCipher(roomKey, roomId)
      .then((cipher) => {
        if (!alive) return;
        cipherRef.current = cipher;
        setKeyReady(true);
      })
      .catch((err) => {
        if (!alive) return;
        cipherRef.current = null;
        setKeyReady(false);
        setKeyError(`房间密钥无效：${err.message}`);
      });
    return () => {
      alive = false;
    };
  }, [roomKey, roomId, cipherRef]);

  function useManualKey(event) {
    event?.preventDefault();
    const next = manualKey.trim();
    if (!next) return;
    sessionStorage.setItem(`wt:key:${roomId}`, next);
    setRoomKey(next);
  }

  function retryRoomInfo() {
    setRoomInfoRetry((value) => value + 1);
  }

  async function renameRoom(event) {
    event.preventDefault();
    if (!ownerToken && roomInfo?.ownerUserId !== user.id) return;
    const nextName = manageName.trim();
    if (!nextName) {
      setManageError('名称不能为空');
      return;
    }
    setManageBusy(true);
    setManageError('');
    try {
      const response = await fetch(`${SERVER_URL}/api/rooms/${roomId}`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'X-Owner-Token': ownerToken,
          Authorization: `Bearer ${account.token}`,
        },
        body: JSON.stringify({ name: nextName }),
      });
      if (response.status === 403) throw new Error('这个浏览器没有房主权限');
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const data = await response.json();
      setRoomInfo((previous) => (previous ? { ...previous, name: data.name } : previous));
      setManageName(data.name);
      setStatus('房间名称已更新');
    } catch (err) {
      setManageError(`保存失败：${err.message}`);
    } finally {
      setManageBusy(false);
    }
  }

  async function destroyRoom() {
    if (!ownerToken && roomInfo?.ownerUserId !== user.id) return;
    setManageBusy(true);
    setManageError('');
    try {
      const response = await fetch(`${SERVER_URL}/api/rooms/${roomId}`, {
        method: 'DELETE',
        headers: { 'X-Owner-Token': ownerToken, Authorization: `Bearer ${account.token}` },
      });
      if (response.status === 403) throw new Error('这个浏览器没有房主权限');
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      onRoomClosed('房间已销毁');
    } catch (err) {
      setManageError(`销毁失败：${err.message}`);
      setManageBusy(false);
    }
  }

  function markShared() {
    setRoomInfo(previous => previous?.mode === 'solo' ? { ...previous, mode: 'shared' } : previous);
  }

  async function enableSharing() {
    const response = await fetch(`${SERVER_URL}/api/rooms/${roomId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${account.token}`, 'X-Owner-Token': ownerToken },
      body: JSON.stringify({ mode: 'shared' }),
    });
    if (!response.ok) throw new Error(response.status === 403 ? '只有房主可以开启邀请' : `开启邀请失败（HTTP ${response.status}）`);
    markShared();
  }

  return {
    roomKey,
    manualKey,
    setManualKey,
    keyReady,
    keyError,
    roomInfo,
    roomInfoState,
    retryRoomInfo,
    ownerToken,
    setOwnerToken,
    computerDelivery,
    manageName,
    setManageName,
    manageBusy,
    manageError,
    confirmDestroy,
    setConfirmDestroy,
    isPublicRoom,
    isSoloRoom,
    soloRoomRef,
    useManualKey,
    renameRoom,
    destroyRoom,
    markShared, enableSharing,
  };
}
