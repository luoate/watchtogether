// Deployment endpoints. The Worker serves the page and the API from the same
// origin; during local development Vite proxies /api to the local Worker.

export const SERVER_URL = import.meta.env.VITE_SERVER_URL || location.origin;

export const AGENT_URL = new URL('/api', SERVER_URL).toString();
