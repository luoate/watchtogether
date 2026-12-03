import { readFile } from 'node:fs/promises';
import { createServer as httpServer } from 'node:http';
import { createServer as httpsServer } from 'node:https';
import { join, resolve } from 'node:path';

const [directory, certificate, privateKey] = process.argv.slice(2);
if (!directory || Boolean(certificate) !== Boolean(privateKey)) {
  console.error('Usage: node scripts/hls-header-fixture.mjs <hls-directory> [certificate.pem key.pem]');
  process.exit(1);
}
const root = resolve(directory);
const origin = 'https://player.example.test';
const referer = origin + '/';
const types = new Map([
  ['m3u8', 'application/vnd.apple.mpegurl'],
  ['ts', 'video/mp2t'],
  ['m4s', 'video/iso.segment'],
  ['mp4', 'video/mp4'],
  ['aac', 'audio/aac'],
  ['key', 'application/octet-stream'],
]);

function rangeFor(header, length) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header);
  if (!match || (!match[1] && !match[2])) return null;
  const start = match[1] ? Number(match[1]) : Math.max(0, length - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(length - 1, Number(match[2])) : length - 1;
  return start <= end && Number.isSafeInteger(start) && Number.isSafeInteger(end) ? { start, end } : null;
}

async function serve(request, response) {
  const path = String(request.url || '').split('?')[0];
  const match = /^\/(off|on)\/([A-Za-z0-9_-]+\.(m3u8|ts|m4s|mp4|aac|key))$/.exec(path);
  const checks = { referer: request.headers.referer === referer, origin: request.headers.origin === origin };
  const send = (status, headers = {}, data) => {
    if (match) console.log(JSON.stringify({ path, ...checks, range: Boolean(request.headers.range), status }));
    response.writeHead(status, { 'Cache-Control': 'no-store', ...headers });
    response.end(request.method === 'HEAD' ? undefined : data);
  };

  if (!match) return send(404);
  if (!['GET', 'HEAD'].includes(request.method)) return send(405, { Allow: 'GET, HEAD' });
  if (!checks.referer || !checks.origin) return send(403);
  let bytes;
  try {
    bytes = await readFile(join(root, match[2]));
  } catch (error) {
    return send(error.code === 'ENOENT' ? 404 : 500);
  }

  const headers = { 'Content-Type': types.get(match[3]), 'Accept-Ranges': 'bytes' };
  if (!request.headers.range) return send(200, { ...headers, 'Content-Length': bytes.length }, bytes);
  const range = rangeFor(request.headers.range, bytes.length);
  if (!range) return send(416, { 'Content-Range': `bytes */${bytes.length}` });
  const part = bytes.subarray(range.start, range.end + 1);
  return send(206, {
    ...headers,
    'Content-Range': `bytes ${range.start}-${range.end}/${bytes.length}`,
    'Content-Length': part.length,
  }, part);
}

const port = Number(process.env.WT_HLS_TEST_PORT || 18791);
const bind = certificate ? (process.env.WT_HLS_TEST_BIND || '127.0.0.1') : '127.0.0.1';
const server = certificate
  ? httpsServer({ cert: await readFile(certificate), key: await readFile(privateKey) }, serve)
  : httpServer(serve);
server.listen(port, bind, () => {
  console.log(`HLS fixture listening on ${certificate ? 'https' : 'http'}://${bind}:${port}`);
  console.log(`Expected Referer: ${referer}  Origin: ${origin}`);
});
