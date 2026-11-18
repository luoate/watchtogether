// Deployment endpoints. The server is same-origin by default; the computer
// agent lives on its own port and speaks WebSocket unless the build polls.

export const SERVER_URL =
  import.meta.env.VITE_SERVER_URL ||
  (location.port === '5173'
    ? `${location.protocol}//${location.hostname}:8080`
    : location.origin);

function deriveAgentUrl(serverUrl) {
  if (import.meta.env.VITE_TRANSPORT === 'polling') return new URL('/api', serverUrl).toString();
  try {
    const url = new URL(serverUrl);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    url.port = '8081';
    url.pathname = '/agent';
    url.search = '';
    url.hash = '';
    return url.toString();
  } catch {
    return 'ws://localhost:8081/agent';
  }
}

export const AGENT_URL = import.meta.env.VITE_AGENT_URL || deriveAgentUrl(SERVER_URL);
