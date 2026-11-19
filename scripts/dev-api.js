// Local API for development: runs the Worker source directly against a
// SQLite-backed D1 shim, so no build step is needed and the code under test is
// the same worker/index.js that deploys. Vite proxies /api here.
import fs from 'node:fs';
import { localD1 } from './local-d1.js';
import { serveWorker } from './dev-sites.js';

fs.mkdirSync('.sites-local', { recursive: true });
const worker = (await import('../worker/index.js')).default;
const db = localD1(process.env.API_DB || '.sites-local/watchtogether.sqlite');
const port = Number(process.env.API_PORT) || 8787;
const server = serveWorker(worker, db, port);
server.on('listening', () => {
  console.log(`WatchTogether API (worker source + local D1): http://127.0.0.1:${port}`);
});
const shutdown = () => server.close(() => { db.sqlite.close(); process.exit(0); });
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
