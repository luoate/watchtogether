// Collapsible room diagnostics at the bottom of the settings tab: mode,
// cipher health and the last few envelopes the server relayed.

import { useSyncExternalStore } from 'react';

export default function RoomInfoPanel({
  visible,
  roomId,
  isPublicRoom,
  roomInfo,
  decryptFailures,
  envelopeLog,
  serverUrl,
  agentUrl,
}) {
  const { count, recent } = useSyncExternalStore(
    envelopeLog.store.subscribe,
    envelopeLog.store.get,
    envelopeLog.store.get,
  );
  return (
    <details className="room-info" hidden={!visible}>
      <summary>房间信息</summary>
      <div className="info-grid">
        <div><dt>房间</dt><dd>{roomId}</dd></div>
        <div><dt>可见性</dt><dd>{isPublicRoom ? '公开' : '私人'}</dd></div>
        <div><dt>加密</dt><dd>AES-256-GCM</dd></div>
        <div><dt>解密失败</dt><dd>{decryptFailures}</dd></div>
        <div><dt>密文</dt><dd>{count}</dd></div>
      </div>
      <p className="panel-note">
        服务器只能看到房间号、发送者、序号和密文长度。视频链接、聊天和播放状态都在密文里。
      </p>
      {isPublicRoom ? (
        <p className="panel-note">
          这是公开房间{roomInfo?.name ? `「${roomInfo.name}」` : ''}：密钥由房间号推导，
          主页上的人不用密码就能加入。服务器仍只转发密文，但内容不保密。
        </p>
      ) : null}
      <div className="envelope-list">
        {recent.map((envelope) => (
          <div className="envelope" key={`${envelope.senderId}:${envelope.seq ?? envelope.clientSeq}`}>
            <span>#{envelope.seq ?? '—'}</span>
            <span>{String(envelope.senderId).slice(0, 10)}</span>
            <span>{envelope.ciphertext?.length || 0} B</span>
          </div>
        ))}
      </div>
      <p className="fineprint">
        服务器 <code>{serverUrl}</code><br />
        电脑端代理 <code>{agentUrl}</code>
      </p>
    </details>
  );
}
