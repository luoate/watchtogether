// URL, route, and per-device room presentation helpers.

export function parseRoomEntry(value) {
  const input = value.trim();
  if (/^[a-z0-9]{6}$/i.test(input)) {
    const id = input.toUpperCase();
    return { id, path: `/r/${id}`, key: '' };
  }
  try {
    const url = new URL(input);
    if (!['http:', 'https:'].includes(url.protocol)) return null;
    const invitation = /^\/i\/([A-Za-z0-9_-]{32,64})\/?$/.exec(url.pathname);
    if (invitation) return { invitation: true, path: '/i/' + invitation[1] + url.hash };
    const match = url.pathname.match(/^\/(r|s)\/([a-z0-9]{6})\/?$/i);
    if (!match) return null;
    const id = match[2].toUpperCase();
    const view = url.searchParams.get('view');
    const query = view === 'classic' || view === 'stage' ? `?view=${view}` : '';
    return { id, path: `/${match[1].toLowerCase()}/${id}${query}`, key: new URLSearchParams(url.hash.slice(1)).get('k') || '' };
  } catch { return null; }
}

export function getOrCreate(storageKey, factory) {
  let value = sessionStorage.getItem(storageKey);
  if (!value) {
    value = factory();
    sessionStorage.setItem(storageKey, value);
  }
  return value;
}

export function roomIdFromPath() {
  const match = location.pathname.match(/^\/r\/([A-Z0-9]{6})\/?$/);
  return match ? match[1] : null;
}

// Experimental shell: same room, same key, different presentation.
export function stageIdFromPath() {
  const match = location.pathname.match(/^\/s\/([A-Z0-9]{6})\/?$/);
  return match ? match[1] : null;
}

// One of three stage skins per room, so the same room looks the same on every
// device without storing anything.
export function stageAccent(roomId) {
  const names = ['ember', 'shore', 'canopy'];
  let hash = 0;
  for (let i = 0; i < roomId.length; i += 1) hash = (hash * 31 + roomId.charCodeAt(i)) | 0;
  return names[Math.abs(hash) % names.length];
}

// Cropping 16:9 to a phone screen throws away most of the frame, so the stage
// letterboxes by default and leaves cropping to a per-device switch.
export function readStageFill() {
  try {
    return localStorage.getItem('wt:stage:fill') === 'cover' ? 'cover' : 'contain';
  } catch {
    return 'contain';
  }
}

// Desktop immersion hides the top bar and the panel column; the preference is
// per device and survives a reload.
export function readStageImmersive() {
  try {
    return localStorage.getItem('wt:stage:immersive') === '1';
  } catch {
    return false;
  }
}

// The stage shell is the default for every room now. An explicit /s/ route
// always shows it, /r/ and plain entries follow the per-room preference, and
// the classic shell stays one menu tap away.
export function readRoomShell(roomId, routeShell) {
  if (routeShell === 'stage' || routeShell === 'classic') return routeShell;
  // `?view=classic` lets any link (or a bookmark) ask for the old shell
  // explicitly without relying on this device's saved preference.
  try {
    const view = new URLSearchParams(location.search).get('view');
    if (view === 'classic' || view === 'stage') return view;
  } catch { /* Ignore malformed search. */ }
  try {
    const saved = localStorage.getItem(`wt:room-view:${roomId}`);
    if (saved === 'classic' || saved === 'stage') return saved;
  } catch { /* Storage may be blocked. */ }
  return 'stage';
}

export function keyFromHash() {
  const raw = location.hash.startsWith('#') ? location.hash.slice(1) : '';
  return new URLSearchParams(raw).get('k') || '';
}
