import { sitePlayer } from '@wt/shared';
import { sdkQuality } from './quality.js';

let twitchLoader;
function loadTwitch() {
  if (window.Twitch?.Player) return Promise.resolve(window.Twitch.Player);
  if (!twitchLoader) twitchLoader = new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = 'https://player.twitch.tv/js/embed/v1.js';
    script.onload = () => {
      if (window.Twitch?.Player) resolve(window.Twitch.Player);
      else { twitchLoader = null; reject(new Error('Twitch 播放器未就绪')); }
    };
    script.onerror = () => { twitchLoader = null; script.remove(); reject(new Error('Twitch 播放器加载失败')); };
    document.head.append(script);
  });
  return twitchLoader;
}

async function connect(host, item, state, signal, blocked, fail) {
  const site = sitePlayer(item, location.hostname);
  let preference = 'auto';
  try { if (localStorage.getItem('wt:quality') === 'data') preference = 'data'; } catch { /* Default on restricted browsers. */ }
  const frame = document.createElement('iframe');
  frame.title = site.label + ' 播放器';
  frame.allow = 'autoplay; fullscreen; picture-in-picture';
  frame.allowFullscreen = true;
  if (site.platform === 'twitch') {
    const Twitch = await loadTwitch();
    signal.throwIfAborted();
    const target = document.createElement('div');
    host.replaceChildren(target);
    const player = new Twitch(target, { video: item.id.split(':v')[1], parent: [location.hostname], width: '100%', height: '100%', autoplay: false });
    let qualityApplied = false;
    function applyQuality() {
      if (qualityApplied || signal.aborted) return;
      try {
        const pick = sdkQuality(player.getQualities(), preference);
        if (pick) { player.setQuality(typeof pick === 'string' ? pick : pick.group || pick.name); qualityApplied = true; }
      } catch { /* Keep the platform default if quality selection is unavailable. */ }
    }
    await new Promise(resolve => {
      let timer;
      signal.addEventListener('abort', () => { clearInterval(timer); target.remove(); resolve(); }, { once: true });
      player.addEventListener(Twitch.READY, () => {
        if (signal.aborted) return;
        applyQuality();
        timer = setInterval(() => state({ time: player.getCurrentTime(), duration: player.getDuration() }), 500);
        resolve();
      });
      player.addEventListener(Twitch.PLAYING, () => { applyQuality(); state({ paused: false }); });
      player.addEventListener(Twitch.PAUSE, () => state({ paused: true }));
      player.addEventListener(Twitch.ENDED, () => state({ ended: true }));
      player.addEventListener(Twitch.PLAYBACK_BLOCKED, blocked);
    });
    signal.throwIfAborted();
    return { play: () => player.play(), pause: () => player.pause(), seek: t => player.seek(t), volume: v => player.setVolume(v) };
  }
  if (site.platform === 'tiktok') {
    const origin = new URL(site.embed).origin;
    const send = (type, value) => frame.contentWindow?.postMessage({ 'x-tiktok-player': true, type, value }, origin);
    await new Promise(resolve => {
      const message = e => {
        if (e.source !== frame.contentWindow || e.origin !== origin || !e.data?.['x-tiktok-player']) return;
        const { type, value } = e.data;
        if (type === 'onPlayerReady') resolve();
        if (type === 'onCurrentTime') state({ time: value?.currentTime, duration: value?.duration });
        if (type === 'onStateChange') {
          if (value === 0) state({ ended: true });
          if (value === 1 || value === 2) state({ paused: value === 2 });
        }
        if (type === 'onPlayerError') { if (value?.errorCode === 3002) blocked(); else fail('该 TikTok 作品无法嵌入播放'); }
      };
      window.addEventListener('message', message, { signal });
      signal.addEventListener('abort', resolve, { once: true });
      frame.src = site.embed;
      host.replaceChildren(frame);
    });
    signal.throwIfAborted();
    return { play: () => send('play'), pause: () => send('pause'), seek: t => send('seekTo', t), volume: v => send(v ? 'unMute' : 'mute') };
  }
  if (site.platform === 'vimeo') {
    const { default: Player } = await import('@vimeo/player');
    signal.throwIfAborted();
    frame.src = site.embed;
    host.replaceChildren(frame);
    const player = new Player(frame);
    signal.addEventListener('abort', () => { void player.destroy().catch(() => {}); }, { once: true });
    player.on('timeupdate', data => state({ time: data.seconds, duration: data.duration }));
    player.on('play', () => state({ paused: false }));
    player.on('pause', () => state({ paused: true }));
    player.on('ended', () => state({ ended: true }));
    player.on('error', () => fail('该 Vimeo 视频无法嵌入播放'));
    await player.ready();
    void player.getQualities().then(options => {
      const pick = sdkQuality(options, preference);
      if (pick && !signal.aborted) return player.setQuality(pick.id);
    }).catch(() => {});
    state({ duration: await player.getDuration() });
    return { play: () => player.play(), pause: () => player.pause(), seek: t => player.setCurrentTime(t), volume: v => player.setVolume(v), rate: v => player.setPlaybackRate(v) };
  }
  await import('@peertube/embed-api/build/player.min.js');
  const PeerTubePlayer = window.PeerTubePlayer;
  signal.throwIfAborted();
  frame.src = site.embed;
  host.replaceChildren(frame);
  const player = new PeerTubePlayer(frame);
  signal.addEventListener('abort', () => {
    // embed-api 0.2 removes the iframe but leaves its message channel registered.
    player.channel?.destroy();
    player.destroy();
  }, { once: true });
  player.addEventListener('playbackStatusUpdate', data => state({
    time: data.position, duration: data.duration, paused: data.playbackState !== 'playing', ended: data.playbackState === 'ended',
  }));
  await player.ready;
  void player.getResolutions().then(options => {
    const pick = sdkQuality(options, preference);
    if (pick && !signal.aborted) return player.setResolution(pick.id);
  }).catch(() => {});
  return { play: () => player.play(), pause: () => player.pause(), seek: t => player.seek(t), volume: v => player.setVolume(v), rate: v => player.setPlaybackRate(v) };
}

export function createSiteShim({ itemId, hostEl, onReady, onError, onStateChange, onAutoplayBlocked }) {
  let controller, adapter, timer, pendingTime, pendingPlay = false, muted = false, volume = 1, rate = 1;
  const events = new EventTarget();
  function emit(name) { events.dispatchEvent(new Event(name)); }
  function command(name, value) {
    return Promise.resolve().then(() => adapter?.[name]?.(value)).catch(() => { if (name === 'play') onAutoplayBlocked(); });
  }
  function stop() {
    clearTimeout(timer);
    controller?.abort();
    adapter = null;
    hostEl.replaceChildren();
    shim.readyState = 0;
  }
  let time = 0;
  const shim = {
    isEmbeddedShim: true, dataset: { itemId }, currentSrc: 'embed:' + itemId,
    duration: NaN, paused: true, ended: false, readyState: 0, error: null,
    buffered: { length: 0 }, seeking: false, videoWidth: 0, videoHeight: 0,
    get currentTime() { return time; },
    set currentTime(v) { if (adapter) void command('seek', v); else pendingTime = v; },
    get muted() { return muted; }, set muted(v) { muted = v; void command('volume', muted ? 0 : volume); },
    get volume() { return volume; }, set volume(v) { volume = v; void command('volume', muted ? 0 : v); },
    get playbackRate() { return rate; },
    set playbackRate(v) { if (adapter?.rate && rate !== v) { rate = v; void command('rate', v); } },
    addEventListener: (...args) => events.addEventListener(...args),
    removeEventListener: (...args) => events.removeEventListener(...args),
    getAttribute: name => name === 'src' ? 'embed:' + itemId : null,
    hasAttribute: name => name === 'src',
    play() { pendingPlay = true; return command('play'); },
    pause() { pendingPlay = false; void command('pause'); },
    removeAttribute(name) { if (name === 'src') stop(); },
    destroy: stop, load() { this.mount(); },
    mount() {
      stop();
      const signal = (controller = new AbortController()).signal;
      shim.error = null;
      shim.ended = false;
      rate = 1;
      function fail(message) {
        if (signal.aborted) return;
        stop(); shim.error = { code: 4 }; onError(message);
      }
      timer = setTimeout(() => fail('播放器未响应，请重试或在原站打开'), 35000);
      function update(data) {
        if (signal.aborted) return;
        if (Number(data.duration) > 0) shim.duration = Number(data.duration);
        if (Number.isFinite(Number(data.time))) { time = Number(data.time); emit('timeupdate'); }
        if (typeof data.paused === 'boolean' && data.paused !== shim.paused) {
          shim.paused = data.paused;
          if (!shim.paused) shim.ended = false;
          onStateChange({ playing: !shim.paused, paused: shim.paused });
        }
        if (data.ended && !shim.ended) { shim.ended = true; shim.paused = true; emit('ended'); }
      }
      connect(hostEl, { id: itemId }, update, signal, () => { if (!signal.aborted) onAutoplayBlocked(); }, fail)
        .then(next => {
          if (signal.aborted) return;
          clearTimeout(timer); adapter = next; shim.readyState = 4;
          void command('volume', muted ? 0 : volume);
          if (pendingTime != null) { void command('seek', pendingTime); pendingTime = null; }
          onReady();
          if (pendingPlay) void command('play');
        }).catch(error => fail(error?.message || '该站点播放器加载失败'));
    },
  };
  return shim;
}
