import http from 'node:http';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { localD1 } from './local-d1.js';

export function serveWorker(worker, db, port = 8787) {
  const server = http.createServer(async (req, res) => {
    try {
      const request = new Request(`http://${req.headers.host}${req.url}`, {
        method: req.method, headers: req.headers,
        ...(!['GET', 'HEAD'].includes(req.method) ? { body: req, duplex: 'half' } : {}),
      });
      const response = await worker.fetch(request, { DB: db });
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(Buffer.from(await response.arrayBuffer()));
    } catch (error) { console.error(error); res.writeHead(500); res.end('Local Worker error'); }
  });
  server.listen(port, '127.0.0.1');
  return server;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  fs.mkdirSync('.sites-local', { recursive: true });
  const worker = (await import('../dist/server/index.js')).default;
  const db = localD1('.sites-local/watchtogether.sqlite');
  const server = serveWorker(worker, db);
  server.on('listening', () => console.log('WatchTogether Sites preview: http://127.0.0.1:8787'));
  const shutdown = () => server.close(() => { db.sqlite.close(); process.exit(0); });
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
