// Parse tab: paste an X link and let the paired computer resolve it.

export default function ParsePanel({
  visible,
  role,
  agentConnected,
  isSoloRoom,
  hostPlayback,
  onChangeHostPlayback,
  user,
  ownerToken,
  computerDelivery,
  tweetId,
  onTweetId,
  onResolve,
}) {
  return (
    <section className="panel" aria-labelledby="parse-title" hidden={!visible}>
      <div className="panel-head">
        <h2 id="parse-title">{role === 'host' ? '解析台' : '载入视频'}</h2>
        <span className="agent-state">
          <span className={`status-dot ${agentConnected ? 'on' : 'off'}`} />
          {agentConnected ? '在线' : '离线'}
        </span>
      </div>

      {role === 'host' ? (
        <>
          <label className="local-playback-option">
            <input type="checkbox" checked={hostPlayback} onChange={event => onChangeHostPlayback(event.target.checked)} />
            <span><strong>本机播放视频</strong><small>{isSoloRoom ? '关闭后仅解析视频，不影响其他设备' : '关闭后仅解析和同步，不影响其他设备'}</small></span>
          </label>
          {agentConnected ? (
            <div className="status-row">
              <span className="status-dot on" />
              电脑端已接管
            </div>
          ) : (
            <p className="panel-note">
              电脑端扩展还没有连上这个房间。请在主页用「电脑」账号配对并保持在线，
              密钥交付后几秒内会自动接管。
            </p>
          )}
          <p className="panel-note">
            解析端由主页统一管理，房间页不用再配对扩展。
          </p>
        </>
      ) : (
        <p className="panel-note">
          这台设备不需要安装扩展。粘贴链接后，由房间里的电脑端解析，
          {isSoloRoom ? '结果会加密传回本房间。' : '结果会加密同步给所有人。'}
        </p>
      )}

      {!user.isComputer && ownerToken && computerDelivery && computerDelivery !== 'ready' ? (
        <p className="panel-note">
          {computerDelivery === 'delivering'
            ? '正在把房间密钥交给电脑端…'
            : `电脑端尚未取得本房间密钥：${computerDelivery}`}
        </p>
      ) : null}

      <form className="form-stack" onSubmit={onResolve}>
        <label className="field">
          <span>X 视频链接</span>
          <input
            className="input"
            value={tweetId}
            onChange={(event) => onTweetId(event.target.value)}
            placeholder="https://x.com/Tessatosx/status/2121133119130751111/video/1"
            autoComplete="off"
            spellCheck={false}
          />
        </label>
        <button className="btn primary block" type="submit" disabled={!agentConnected}>
          解析并载入
        </button>
      </form>

      {!agentConnected ? (
        <p className="panel-note">电脑端不在线，链接暂时无法解析。</p>
      ) : null}
    </section>
  );
}
