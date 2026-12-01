import { useEffect, useState } from 'react';
import { enterInvitation, invitationAPI } from '../invitations.js';
import { keyFromHash } from '../utils/room-url.js';

export default function Invitation({ account, inviteId }) {
  const [info, setInfo] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [retry, setRetry] = useState(0);
  const key = keyFromHash();
  useEffect(() => {
    const controller = new AbortController();
    setError('');
    if (!/^[A-Za-z0-9_-]{43}$/.test(key)) {
      setError('邀请链接缺少有效密钥，请复制朋友分享的完整链接。');
      return;
    }
    let timer;
    function load() {
      invitationAPI(account, inviteId, { signal: controller.signal }).then(result => {
        if (controller.signal.aborted) return;
        if (result.isOwner && result.state === 'active') { enterInvitation({ ...result, key }); return; }
        setInfo(result);
        if (result.isOwner && result.state === 'pending') timer = setTimeout(load, 3000);
      }).catch(err => { if (!controller.signal.aborted) setError(err.message); });
    }
    load();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [account.token, inviteId, key, retry]);
  async function accept() {
    if (!info || busy) return;
    setBusy(true);
    setError('');
    try {
      if (info.isOwner && info.state === 'pending') {
        location.replace('/');
        return;
      }
      const result = info.state === 'active' ? info : await invitationAPI(account, inviteId, { method: 'POST', accept: true, body: {} });
      enterInvitation({ ...result, key });
    } catch (err) { setError(err.message); setBusy(false); }
  }
  return <main className="gate-main">
    <h1>{info?.isOwner ? '你的观看邀请' : '一起看视频'}</h1>
    {error && <p role="alert">{error}</p>}
    {info ? <>
      <p>{info.isOwner ? '朋友接受邀请后，你们将进入同一个房间。' : '加入后会接上朋友分享的视频和待播队列。'}</p>
      <button className="btn primary" disabled={busy} onClick={accept}>{busy ? '正在进入…' : info.isOwner ? '继续单人观看' : info.state === 'pending' ? '接受邀请并一起看' : '进入房间'}</button>
    </> : error ? <button className="btn secondary" onClick={() => setRetry(n => n + 1)}>重试</button> : <p role="status">正在读取邀请…</p>}
    <a href="/" className="text-button">返回单人观看</a>
  </main>;
}
