// Username-only account state. There is no password: the token is a bearer
// credential that says which display name this browser uses. It is not a
// security boundary for room content, which stays protected by the room key.
const TOKEN_KEY = 'wt:accountToken';
const USER_KEY = 'wt:accountUser';

export function currentAccount() {
  try {
    const token = localStorage.getItem(TOKEN_KEY) || '';
    const user = JSON.parse(localStorage.getItem(USER_KEY) || 'null');
    return token && user?.id ? { token, user } : null;
  } catch {
    return null;
  }
}

export function saveAccount(account) {
  if (!account?.token || !account?.user?.id) return null;
  localStorage.setItem(TOKEN_KEY, account.token);
  localStorage.setItem(USER_KEY, JSON.stringify(account.user));
  return account;
}

export function clearAccount() {
  localStorage.removeItem(TOKEN_KEY);
  localStorage.removeItem(USER_KEY);
}

async function readJson(response) {
  try {
    return await response.json();
  } catch {
    return {};
  }
}

export async function login(serverUrl, username) {
  const response = await fetch(`${serverUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username }),
  });
  const data = await readJson(response);
  if (!response.ok) {
    throw new Error(data.error === 'bad_username'
      ? '用户名需要 1-20 个字母、数字、汉字、下划线或短横线'
      : data.error === 'account_not_found' ? '用户不存在，请联系管理员添加'
        : (data.error || `HTTP ${response.status}`));
  }
  return saveAccount({ token: data.token, user: data.user });
}

export async function loginAdmin(serverUrl, username, password) {
  const response = await fetch(`${serverUrl}/api/auth/admin-login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  const data = await readJson(response);
  if (!response.ok) throw new Error(data.error === 'bad_credentials' ? '账号或密码错误' : (data.error || `HTTP ${response.status}`));
  return saveAccount({ token: data.token, user: data.user });
}

export async function verifyAccount(serverUrl, token) {
  try {
    const response = await fetch(`${serverUrl}/api/auth/me`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    // null means the token is no longer valid; undefined means the server could
    // not be asked, so the stored session is kept for the next attempt.
    if (response.status === 401) return null;
    if (!response.ok) return undefined;
    const data = await readJson(response);
    return data.user?.id ? { token, user: data.user } : null;
  } catch {
    return undefined;
  }
}
