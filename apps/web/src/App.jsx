import React, { lazy, Suspense, useEffect, useState } from 'react';
import { SERVER_URL } from './config.js';
import { clearAccount, currentAccount, saveAccount, verifyAccount } from './account.js';
import { roomIdFromPath, stageIdFromPath } from './utils/room-url.js';
import LoginScreen from './views/LoginScreen.jsx';
import Home from './views/Home.jsx';
import Invitation from './views/Invitation.jsx';

function RoomLoadError() {
  return (
    <main className="gate-main" role="alert">
      <p>房间界面加载失败，请检查网络后重试。</p>
      <button className="btn secondary" onClick={() => location.reload()}>重新加载</button>
    </main>
  );
}

const Room = lazy(() => import('./room/Room.jsx').catch(() => ({ default: RoomLoadError })));

export default function App() {
  const [account, setAccount] = useState(() => currentAccount());
  const [checking, setChecking] = useState(() => Boolean(currentAccount()?.token));

  useEffect(() => {
    const stored = currentAccount();
    if (!stored) return undefined;
    let alive = true;
    verifyAccount(SERVER_URL, stored.token).then((verified) => {
      if (!alive) return;
      if (verified === null) {
        clearAccount();
        setAccount(null);
      } else if (verified) {
        saveAccount(verified);
        setAccount(verified);
      }
      setChecking(false);
    });
    return () => {
      alive = false;
    };
  }, []);

  function logout() {
    clearAccount();
    setAccount(null);
  }

  function handleLogin(next) {
    setAccount(next);
  }

  if (checking) {
    return (
      <div className="gate">
        <main className="gate-main">
          <p className="panel-note">正在恢复登录…</p>
        </main>
      </div>
    );
  }
  if (!account) return <LoginScreen onLogin={handleLogin} />;

  const stageId = stageIdFromPath();
  const roomId = stageId || roomIdFromPath();
  const inviteId = /^\/i\/([A-Za-z0-9_-]{32,64})\/?$/.exec(location.pathname)?.[1];
  if (inviteId) return <Invitation account={account} inviteId={inviteId} />;
  if (!roomId && (account.user.isComputer || account.user.isAdmin || location.pathname === '/rooms')) {
    return <Home account={account} onLogout={logout} />;
  }
  return (
    <Suspense fallback={<main className="gate-main" role="status">正在载入房间…</main>}>
      <Room key={account.user.id + '/' + (roomId || '')} roomId={roomId || ''} localSolo={!roomId}
        account={account} onLogout={logout} shell={stageId ? 'stage' : ''} />
    </Suspense>
  );
}
