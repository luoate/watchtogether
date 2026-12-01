// Device credentials stay in the parser's local store, outside account and room settings.
const keys = { twitch: 'wtSiteAccess:twitch', vimeo: 'wtSiteAccess:vimeo' };

function storedKey(site) {
  if (!Object.hasOwn(keys, site)) throw new Error('该站点不使用找片凭据');
  return keys[site];
}

export async function discoveryCredentials(local, env = globalThis.process?.env || {}) {
  const stored = await local.get(Object.values(keys));
  const twitch = stored[keys.twitch], vimeo = stored[keys.vimeo];
  return {
    WT_TWITCH_CLIENT_ID: twitch ? twitch.clientId : env.WT_TWITCH_CLIENT_ID,
    WT_TWITCH_APP_TOKEN: twitch ? twitch.token : env.WT_TWITCH_APP_TOKEN,
    WT_VIMEO_ACCESS_TOKEN: vimeo ? vimeo.token : env.WT_VIMEO_ACCESS_TOKEN,
  };
}

export async function accessStatus(local, site, env = globalThis.process?.env || {}) {
  const key = storedKey(site);
  if ((await local.get(key))[key]) return { source: 'local' };
  const configured = site === 'vimeo' ? env.WT_VIMEO_ACCESS_TOKEN : env.WT_TWITCH_CLIENT_ID && env.WT_TWITCH_APP_TOKEN;
  return { source: configured ? 'environment' : 'none' };
}

export async function updateSiteAccess(local, site, input, fetchImpl) {
  const key = storedKey(site);
  if (input?.clear === true) {
    await local.remove(key);
    return accessStatus(local, site);
  }
  const token = String(input?.token || '').trim();
  const clientId = String(input?.clientId || '').trim();
  if (!/^[\x21-\x7e]{1,2048}$/.test(token)) throw new Error('请填写有效的 Access Token');
  const twitch = site === 'twitch';
  if (twitch && !/^[a-zA-Z0-9]{1,128}$/.test(clientId)) throw new Error('请填写 Twitch 应用的 Client ID');
  const url = twitch ? 'https://api.twitch.tv/helix/search/channels?query=music&first=1'
    : 'https://api.vimeo.com/videos?query=music&per_page=1';
  let response, data;
  try {
    response = await fetchImpl(url, {
      headers: { Authorization: 'Bearer ' + token, ...(twitch ? { 'Client-Id': clientId } : {}) },
      credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(12000),
    });
    if (response.ok) data = await response.json();
  } catch { throw new Error('连接平台失败，请检查网络后重试'); }
  if (!response.ok || !Array.isArray(data?.data)) {
    throw new Error('平台未通过搜索权限验证（HTTP ' + response.status + '），请检查凭据或稍后重试');
  }
  // In Chrome, local storage is otherwise visible to extension content scripts.
  await local.setAccessLevel?.({ accessLevel: 'TRUSTED_CONTEXTS' });
  await local.set({ [key]: twitch ? { token, clientId } : { token } });
  return { source: 'local' };
}
