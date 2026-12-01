import { build } from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
process.chdir(root);
await import('./sync-shared.js');
const result = spawnSync(process.execPath, [path.join(root, 'node_modules/vite/bin/vite.js'), 'build'], {
  cwd: path.join(root, 'apps/web'), stdio: 'inherit',
});
if (result.status !== 0) process.exit(result.status || 1);
const types = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };
const assets = {};
function collect(dir, prefix = '') {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const relative = `${prefix}/${entry.name}`;
    if (entry.isDirectory()) collect(path.join(dir, entry.name), relative);
    else assets[relative] = [types[path.extname(entry.name)] || 'application/octet-stream', fs.readFileSync(path.join(dir, entry.name)).toString('base64')];
  }
}
collect('apps/web/dist');
fs.mkdirSync('dist/server', { recursive: true });
fs.mkdirSync('dist/.openai', { recursive: true });
fs.copyFileSync('.openai/hosting.json', 'dist/.openai/hosting.json');
await build({
  stdin: { contents: `import api from './worker/index.js';
    const assets = ${JSON.stringify(assets)};
    export default { async fetch(request, env, ctx) {
      const url = new URL(request.url);
      if (url.pathname.startsWith('/api/')) return api.fetch(request, env, ctx);
      if (request.method !== 'GET' && request.method !== 'HEAD') return new Response('Method not allowed', {status:405});
      const appRoute = ['/', '/rooms'].includes(url.pathname) || /^\\/(?:r|s)\\/[A-Z0-9]{6}\\/?$/.test(url.pathname) || /^\\/i\\/[A-Za-z0-9_-]{32,64}\\/?$/.test(url.pathname);
      const asset = assets[url.pathname] || (appRoute ? assets['/index.html'] : null);
      if (!asset) return new Response('Not found', {status:404});
      return new Response(request.method === 'HEAD' ? null : Uint8Array.from(atob(asset[1]), c => c.charCodeAt(0)), { headers: {
        'Content-Type': asset[0], 'X-Content-Type-Options': 'nosniff',
        'Cache-Control': url.pathname.startsWith('/assets/') ? 'public,max-age=31536000,immutable' : 'no-cache'
      }});
    }};`, resolveDir: root, sourcefile: 'sites-entry.js' },
  bundle: true, format: 'esm', platform: 'browser', target: 'es2022', outfile: 'dist/server/index.js', minify: true,
});
console.log('[sites] Worker + embedded frontend built at dist/server/index.js');
