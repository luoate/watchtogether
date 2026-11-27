import React, { useEffect, useState } from 'react';
import { SERVER_URL } from './config.js';
import { clearAccount, currentAccount, saveAccount, verifyAccount } from './account.js';
import { roomIdFromPath, stageIdFromPath } from './utils/room-url.js';
import LoginScreen from './views/LoginScreen.jsx';
import Home from './views/Home.jsx';
import Room from './room/Room.jsx';
import './styles.css';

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
    // Home reads this once its room list arrives and reopens the latest room.
    sessionStorage.setItem('wt:resumeOnce', '1');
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
  if (stageId) return <Room roomId={stageId} account={account} onLogout={logout} shell="stage" />;
  const roomId = roomIdFromPath();
  if (!roomId) return <Home account={account} onLogout={logout} />;
  return <Room roomId={roomId} account={account} onLogout={logout} />;
}
