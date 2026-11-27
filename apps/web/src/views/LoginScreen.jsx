import React, { useState } from 'react';
import { SERVER_URL } from '../config.js';
import { login, loginAdmin } from '../account.js';
import { Icon } from '../icons.jsx';
import { useTheme } from '../theme.js';
import { Brand, ThemeToggle } from '../components/Chrome.jsx';

export default function LoginScreen({ onLogin }) {
  const isMobile = Boolean(navigator.userAgentData?.mobile)
    || /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent)
    || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const [adminEntry, setAdminEntry] = useState(!isMobile);
  const [username, setUsername] = useState(() => (isMobile ? '' : 'admin'));
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [theme, toggleTheme] = useTheme();

  async function submit(event, value) {
    event?.preventDefault();
    const name = String(value ?? username).trim();
    if (!name) {
      setError('请输入用户名');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const account = adminEntry
        ? await loginAdmin(SERVER_URL, name, password)
        : await login(SERVER_URL, name);
      if (!account) throw new Error('登录失败');
      onLogin(account);
    } catch (err) {
      setError(`登录失败：${err.message}`);
      setBusy(false);
    }
  }

  return (
    <div className="gate">
      <header className="entry-top">
        <Brand />
        <ThemeToggle theme={theme} onToggle={toggleTheme} />
      </header>
      <main className="gate-main">
        <section className="gate-card" aria-labelledby="login-title">
          <div>
            <p className="eyebrow">WatchTogether</p>
            <h1 id="login-title">{adminEntry ? '管理员登录' : (isMobile ? '手机端登录' : '电脑端登录')}</h1>
          </div>
          <form className="form-stack" onSubmit={submit}>
            <label className="field">
              <span>用户名</span>
              <input
                className="input"
                value={username}
                onChange={(event) => setUsername(event.target.value)}
                placeholder={adminEntry ? '管理员账号' : '用户名'}
                maxLength={20}
                autoComplete="username"
                autoFocus
              />
            </label>
            {adminEntry ? (
              <label className="field">
                <span>密码</span>
                <input className="input" type="password" value={password} onChange={event => setPassword(event.target.value)} autoComplete="current-password" />
              </label>
            ) : null}
            <button className="btn primary block" type="submit" disabled={busy}>
              {busy ? '正在进入' : '进入'}
              {busy ? null : <Icon name="arrow-right" size={17} />}
            </button>
          </form>
          <button type="button" className="text-button login-alt" disabled={busy} onClick={() => {
            setAdminEntry(value => !value);
            setUsername(adminEntry ? '' : 'admin');
            setPassword('');
            setError('');
          }}>{adminEntry ? '普通用户登录' : '管理员入口'}</button>
          {error ? <p className="error" role="alert">{error}</p> : null}
        </section>
      </main>
    </div>
  );
}
