// Offline checks for apps/daemon phase 1.
//
// Everything here runs without an X account and without starting a browser:
// cookie formats, Set-Cookie writeback, DOM-free shell/signature extraction,
// operation discovery, timeline parsing, the HTTP transport, and the hybrid
// engine's degradation rules. Live behaviour is exercised by
// `wt-daemon test-x` with a real session.

import http from 'node:http';
import net from 'node:net';
import zlib from 'node:zlib';

import { CookieJar, parseCookieInput } from '../apps/daemon/src/cookie-jar.js';
import { createTransport } from '../apps/daemon/src/http-transport.js';
import { createProxiedFetch } from '../apps/daemon/src/proxied-fetch.js';
import { createOpStore, XDirectProvider } from '../apps/daemon/src/x-direct.js';
import {
  candidateBrowserPaths,
  desktopUserAgent,
  userAgentMetadata,
} from '../apps/daemon/src/cdp-client.js';
import { HybridXProvider } from '../apps/daemon/src/x-hybrid.js';
import { XBrowserProvider } from '../apps/daemon/src/x-browser.js';
import { MemoryStore } from '../apps/daemon/src/storage.js';
import { normalizeConfig } from '../apps/daemon/src/config.js';
import { isDegradableError, XError } from '../apps/daemon/src/x-errors.js';
import {
  CDN,
  chunkUrls,
  createSigner,
  findOpInSource,
  ondemandHash,
  parseShellMaterial,
  parseTimeline,
  toItem,
} from '../apps/daemon/src/x-sign.js';

let passed = 0;
function assert(condition, message) {
  if (!condition) throw new Error(message);
  passed += 1;
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const keyBytes = [17, 23, 31, 1, 61, 0, 13, 29, 37, 43, 53, 59];
const siteKey = Buffer.from(keyBytes).toString('base64');
const framePath = `123456789${'10 20 30 40 50 60 70 80 90 100 110 120 130 140 150 160'}`
  + `C${'11 21 31 41 51 61 71 81 91 101 111 121 131 141 151 161'}`;

function animFrame(index) {
  return `<svg id="loading-x-anim-${index}"><g><path d="M0 0h18v18H0V0z"/><path d="${framePath}"/></g></svg>`;
}

const SHELL_HTML = [
  '<html><head>',
  `<meta name="twitter-site-verification" content="${siteKey}">`,
  `<script src="${CDN}main.abcdef123.js"></script>`,
  '</head><body>',
  [0, 1, 2, 3].map(animFrame).join(''),
  '<script>',
  'e=>(({1:"ondemand.s"})[e]||e)+"."+({1:"deadbeef"})[e]+"a.js"',
  '"ondemand.s":"deadbeef"',
  '</script>',
  '</body></html>',
].join('\n');

const ONDEMAND_SOURCE = 'var g=[1,2,3];function x(){return[(g[3], 16),(g[5], 16),(g[7], 16)]}';

const TIMELINE_JSON = {
  data: {
    timeline: {
      instructions: [
        {
          entries: [
            {
              entryId: 'tweet-1',
              content: {
                itemContent: {
                  tweet_results: {
                    result: {
                      rest_id: '1234567890',
                      legacy: {
                        full_text: 'look at this https://t.co/abc',
                        favorite_count: 7,
                        extended_entities: {
                          media: [{
                            type: 'video',
                            url: 'https://t.co/abc',
                            media_url_https: 'https://pbs.twimg.com/poster.jpg',
                            video_info: {
                              duration_millis: 4200,
                              aspect_ratio: [16, 9],
                              variants: [
                                { content_type: 'video/mp4', bitrate: 832000, url: 'https://video.twimg.com/lo.mp4' },
                                { content_type: 'video/mp4', bitrate: 2176000, url: 'https://video.twimg.com/hi.mp4' },
                              ],
                            },
                          }],
                        },
                      },
                      core: {
                        user_results: {
                          result: {
                            core: { screen_name: 'example', name: 'Example' },
                            avatar: { image_url: 'https://pbs.twimg.com/avatar.jpg' },
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
            {
              entryId: 'cursor-bottom-1',
              content: { cursorType: 'Bottom', value: 'CURSOR-ONE' },
            },
          ],
        },
      ],
    },
  },
};

const TWEET_RESULT = TIMELINE_JSON.data.timeline.instructions[0].entries[0]
  .content.itemContent.tweet_results.result;

// ---------------------------------------------------------------------------
// 1. Cookie input formats
// ---------------------------------------------------------------------------

{
  const header = parseCookieInput('Cookie: auth_token=aaa; ct0=bbb');
  assert(header.format === 'header' && header.entries.length === 2, 'Cookie header parses into two cookies');
  assert(header.entries.find(entry => entry.name === 'ct0').value === 'bbb', 'Cookie header keeps values');

  const object = parseCookieInput({ auth_token: 'aaa', ct0: 'bbb' });
  assert(object.format === 'object' && object.entries.length === 2, 'plain object cookies parse');

  const json = parseCookieInput(JSON.stringify({
    cookies: [{ name: 'auth_token', value: 'aaa', domain: '.x.com', path: '/' }],
  }));
  assert(json.format === 'json' && json.entries.length === 1, 'JSON cookie export parses');

  const netscape = parseCookieInput([
    '# Netscape HTTP Cookie File',
    '.x.com\tTRUE\t/\tTRUE\t0\tauth_token\taaa',
    '.x.com\tTRUE\t/\tTRUE\t0\tct0\tbbb',
  ].join('\n'));
  assert(netscape.format === 'netscape' && netscape.entries.length === 2, 'Netscape cookies.txt parses');

  const foreign = parseCookieInput('session=abc; theme=dark');
  assert(foreign.entries.every(entry => entry.domain === 'x.com'), 'header cookies default to x.com');

  let rejected = false;
  try {
    parseCookieInput('not a cookie');
  } catch {
    rejected = true;
  }
  assert(rejected, 'unrecognised cookie text is rejected');
}

// ---------------------------------------------------------------------------
// 2. Cookie jar: replay, Set-Cookie, browser merge
// ---------------------------------------------------------------------------

{
  const jar = new CookieJar({ autoSave: false, now: () => 1_000_000 });
  jar.import('auth_token=aaa; ct0=old');
  assert(jar.hasLogin(), 'jar reports a complete login');
  assert(jar.headerFor('https://x.com/home').includes('auth_token=aaa'), 'jar replays x.com cookies');

  jar.applySetCookie(
    ['ct0=new; Path=/; Secure; HttpOnly', 'guest_id=v1%3A123; Path=/'],
    new URL('https://x.com/i/api/graphql/abc/SearchTimeline'),
  );
  assert(jar.get('ct0') === 'new', 'Set-Cookie rotates ct0');
  assert(jar.get('guest_id').startsWith('v1'), 'Set-Cookie adds new cookies');

  jar.applySetCookie(['csrf_only=1; Path=/i/api'], new URL('https://x.com/home'));
  assert(!jar.headerFor('https://x.com/home').includes('csrf_only'),
    'path-scoped cookies are not sent to other paths');
  assert(jar.headerFor('https://x.com/i/api/1.1/account/settings.json').includes('csrf_only'),
    'path-scoped cookies are sent on matching paths');

  jar.applySetCookie(['auth_token=; Max-Age=0; Path=/'], new URL('https://x.com/home'));
  assert(!jar.has('auth_token'), 'expired Set-Cookie removes the cookie');

  const merged = new CookieJar({ autoSave: false, now: () => 1_000_000 });
  merged.import('auth_token=aaa; ct0=old');
  const count = merged.mergeCdpCookies([
    { name: 'auth_token', value: 'fresh', domain: '.x.com', path: '/', secure: true, httpOnly: true },
    { name: 'ct0', value: 'fresh-csrf', domain: '.x.com', path: '/', secure: true, httpOnly: false },
    { name: 'unrelated', value: 'nope', domain: 'example.com', path: '/' },
  ]);
  assert(count === 2, 'browser merge ignores foreign domains');
  assert(merged.get('auth_token') === 'fresh' && merged.get('ct0') === 'fresh-csrf',
    'browser merge replaces the session cookies');
  assert(merged.toCdpCookies().every(cookie => cookie.domain.endsWith('x.com')),
    'CDP export only contains x.com cookies');
}

// ---------------------------------------------------------------------------
// 3. Shell / signature extraction
// ---------------------------------------------------------------------------

{
  const material = parseShellMaterial(SHELL_HTML);
  assert(material.keyBytes.length === keyBytes.length, 'site verification decodes to key bytes');
  assert(material.frames.length === 4, 'all loading-x-anim frames are found');

  assert(ondemandHash(SHELL_HTML) === 'deadbeef', 'ondemand hash is read from the shell');

  const signer = createSigner({ html: SHELL_HTML, onDemandSource: ONDEMAND_SOURCE });
  assert(/^[0-9A-Za-z]+$/.test(signer.animationKey) && signer.animationKey.length > 8,
    'animation key is produced');
  const signature = await signer.sign('GET', '/i/api/graphql/x/SearchTimeline', 123456789, 42);
  assert(/^[A-Za-z0-9+/]+$/.test(signature) && signature.length > 20, 'transaction id is base64 without padding');
  const second = await signer.sign('GET', '/i/api/graphql/x/SearchTimeline', 123456789, 42);
  assert(signature === second, 'signature is deterministic for the same inputs');

  let failed = null;
  try {
    parseShellMaterial('<html><body>blocked</body></html>');
  } catch (error) {
    failed = error;
  }
  assert(failed?.code === 'shell_parse_failed', 'a missing shell raises shell_parse_failed');
  assert(isDegradableError(failed), 'shell_parse_failed is degradable');
}

// ---------------------------------------------------------------------------
// 4. Operation discovery
// ---------------------------------------------------------------------------

{
  const source = 'queryId:"SEARCHQID",operationName:"SearchTimeline",operationType:"query",'
    + 'metadata:{featureSwitches:["feature_a","feature_b"]}';
  const found = findOpInSource(source, 'SearchTimeline');
  assert(found?.id === 'SEARCHQID' && found.method === 'GET', 'operation id is discovered');
  assert(found.features.join(',') === 'feature_a,feature_b', 'feature switches are captured');

  const reordered = 'operationName:"UserMedia",other:1,queryId:"USERQID",operationType:"query"';
  assert(findOpInSource(reordered, 'UserMedia')?.id === 'USERQID', 'name-before-id ordering still resolves');
  assert(findOpInSource(source, 'MissingOp') === null, 'unknown operations return null');

  const urls = chunkUrls(SHELL_HTML);
  assert(urls.main === `${CDN}main.abcdef123.js`, 'main bundle url is found');
  assert(urls['ondemand.s'] === `${CDN}ondemand.s.deadbeefa.js`, 'ondemand bundle url is found');
}

// ---------------------------------------------------------------------------
// 5. Timeline parsing
// ---------------------------------------------------------------------------

{
  const parsed = parseTimeline(TIMELINE_JSON);
  assert(parsed.items.length === 1 && parsed.cursor === 'CURSOR-ONE', 'timeline items and cursor parse');
  const item = parsed.items[0];
  assert(item.id === '1234567890' && item.screenName === 'example', 'tweet identity parses');
  assert(item.video.url.endsWith('/hi.mp4'), 'the highest bitrate mp4 is selected');
  assert(item.video.variants.length === 2, 'all mp4 variants are kept');
  assert(!item.text.includes('https://t.co/abc'), 'media short link is removed from the text');

  assert(toItem(null) === null, 'empty tweet results yield null');
  assert(parseTimeline({}).items.length === 0, 'empty timelines parse to an empty list');
}

// ---------------------------------------------------------------------------
// 6. HTTP transport (local server, gzip)
// ---------------------------------------------------------------------------

{
  const server = http.createServer((request, response) => {
    if (request.url === '/gzip') {
      const body = zlib.gzipSync(JSON.stringify({ gzipped: true }));
      response.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip' });
      response.end(body);
      return;
    }
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ method: request.method, url: request.url }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const transport = createTransport({});
  try {
    const plain = await transport.request(`http://127.0.0.1:${port}/hello?x=1`, {});
    assert(plain.status === 200 && JSON.parse(plain.body).url === '/hello?x=1', 'transport performs GET');
    const gzipped = await transport.request(`http://127.0.0.1:${port}/gzip`, {});
    assert(JSON.parse(gzipped.body).gzipped === true, 'transport decompresses gzip');
  } finally {
    transport.close();
    await new Promise((resolve) => server.close(resolve));
  }
}

// A transport configured with a proxy must send every request through the
// CONNECT tunnel. The target hostname here does not resolve, and only the mock
// proxy knows how to reach the local server, so a transport that ignores the
// tunnel and dials the target directly fails instead of silently bypassing the
// proxy. (Regression guard: `options.createConnection` is ignored by Node when
// `agent: false`, which did exactly that.)
{
  const server = http.createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ url: request.url, viaProxy: true }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  const tunnels = [];
  const proxy = http.createServer();
  proxy.on('connect', (request, clientSocket, head) => {
    tunnels.push(request.url);
    const [, portText] = request.url.split(':');
    const upstream = net.connect(Number(portText), '127.0.0.1', () => {
      clientSocket.write('HTTP/1.1 200 Connection established\r\n\r\n');
      if (head?.length) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    upstream.on('error', () => clientSocket.destroy());
    clientSocket.on('error', () => upstream.destroy());
  });
  await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  const { port: proxyPort } = proxy.address();

  const transport = createTransport({ proxyUrl: `http://127.0.0.1:${proxyPort}` });
  try {
    const response = await transport.request(`http://wt-tunnel.invalid:${port}/tunnelled`, {});
    assert(response.status === 200 && JSON.parse(response.body).url === '/tunnelled',
      'proxied request travels through the CONNECT tunnel');
    assert(tunnels.length === 1 && tunnels[0] === `wt-tunnel.invalid:${port}`,
      'proxied request opens exactly one CONNECT tunnel');
  } finally {
    transport.close();
    await new Promise((resolve) => proxy.close(resolve));
    await new Promise((resolve) => server.close(resolve));
  }
}

// ---------------------------------------------------------------------------
// 6b. Site traffic follows the proxy
//
// Node's fetch cannot use a proxy, so server traffic used to ignore proxy.url
// entirely; with TUN off a blocked network answered with a Cloudflare HTML 403
// that the daemon misreported as an expired computer token. The adapter dials
// directly first and falls back to the proxy on a network failure or an HTML
// edge page, remembering the host afterwards.
// ---------------------------------------------------------------------------

{
  const app = http.createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => { body += chunk; });
    request.on('end', () => {
      if (request.url === '/401') {
        response.writeHead(401, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: 'auth_required' }));
        return;
      }
      if (request.url === '/slow') {
        setTimeout(() => {
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end('{}');
        }, 2_000);
        return;
      }
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ method: request.method, url: request.url, body }));
    });
  });
  await new Promise((resolve) => app.listen(0, '127.0.0.1', resolve));
  const appPort = app.address().port;

  const blockedHits = [];
  const blocked = http.createServer((request, response) => {
    blockedHits.push(request.url);
    response.writeHead(403, { 'content-type': 'text/html; charset=UTF-8' });
    response.end('<html><title>Attention Required! | Cloudflare</title></html>');
  });
  await new Promise((resolve) => blocked.listen(0, '127.0.0.1', resolve));
  const blockedPort = blocked.address().port;

  const proxyHits = [];
  const proxy = http.createServer();
  proxy.on('connect', (request, clientSocket, head) => {
    proxyHits.push(request.url);
    const upstream = net.connect(appPort, '127.0.0.1', () => {
      clientSocket.write('HTTP/1.1 200 Connection established\r\n\r\n');
      if (head?.length) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    upstream.on('error', () => clientSocket.destroy());
    clientSocket.on('error', () => upstream.destroy());
  });
  await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  const proxyUrl = `http://127.0.0.1:${proxy.address().port}`;
  const config = { proxy: { url: proxyUrl, scope: 'x-only' } };

  const close = async (server) => {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  };

  try {
    // The host cannot resolve, so only the proxy can reach the app.
    const viaProxy = createProxiedFetch({ config });
    const relayed = await viaProxy(`http://wt-site.invalid:${appPort}/direct-blocked`);
    assert(relayed.ok && JSON.parse(await relayed.text()).url === '/direct-blocked',
      'site requests fall back to the proxy when the direct dial fails');

    // A Cloudflare-style HTML 403 is retried through the proxy with the body.
    const adaptive = createProxiedFetch({ config });
    const blockedOnce = await adaptive(`http://127.0.0.1:${blockedPort}/site`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"ping":1}',
    });
    const blockedBody = JSON.parse(await blockedOnce.text());
    assert(blockedOnce.ok && blockedBody.method === 'POST' && blockedBody.body === '{"ping":1}',
      'an HTML block page is retried through the proxy with the request intact');
    const hitsAfterFirst = blockedHits.length;
    const second = await adaptive(`http://127.0.0.1:${blockedPort}/site`);
    assert(second.ok && blockedHits.length === hitsAfterFirst,
      'a blocked host is remembered and skips the direct attempt');

    // The app's own JSON 401 is an answer, not a block: no proxy round trip.
    const direct = createProxiedFetch({ config });
    const proxyHitsBefore = proxyHits.length;
    const unauthorized = await direct(`http://127.0.0.1:${appPort}/401`);
    assert(unauthorized.status === 401 && (await unauthorized.json()).error === 'auth_required',
      'an app-level JSON error is returned as-is');
    assert(proxyHits.length === proxyHitsBefore, 'an app-level error does not go through the proxy');

    // scope=all sends site traffic through the proxy first.
    const all = createProxiedFetch({ config: { proxy: { url: proxyUrl, scope: 'all' } } });
    const viaAll = await all(`http://127.0.0.1:${appPort}/everything`);
    assert(viaAll.ok && proxyHits.length === proxyHitsBefore + 1,
      'proxy.scope=all sends site traffic through the proxy');

    // An aborted signal stops the in-flight request.
    const bare = createProxiedFetch({});
    let abortName = '';
    try {
      await bare(`http://127.0.0.1:${appPort}/slow`, { signal: AbortSignal.timeout(100) });
    } catch (error) {
      abortName = error?.name || '';
    }
    assert(abortName === 'AbortError', 'an aborted fetch rejects with AbortError');
  } finally {
    await close(proxy);
    await close(blocked);
    await close(app);
  }
}

// ---------------------------------------------------------------------------
// 7. Direct provider request assembly (fake transport, no network)
// ---------------------------------------------------------------------------

{
  const calls = [];
  const fakeTransport = {
    async request(url, options) {
      calls.push({ url: url.toString(), options });
      if (url.toString().endsWith('/home')) return { ok: true, status: 200, headers: {}, body: SHELL_HTML };
      if (url.toString().includes('ondemand.s')) {
        return { ok: true, status: 200, headers: {}, body: ONDEMAND_SOURCE };
      }
      if (url.toString().includes('TweetResultByRestId')) {
        return {
          ok: true,
          status: 200,
          headers: {},
          body: JSON.stringify({ data: { tweetResult: { result: TWEET_RESULT } } }),
        };
      }
      if (url.toString().includes('account/settings.json')) {
        return { ok: true, status: 200, headers: {}, body: JSON.stringify({ screen_name: 'example' }) };
      }
      if (url.toString().includes('UserByScreenName')) {
        return {
          ok: true,
          status: 200,
          headers: {},
          body: JSON.stringify({
            data: { user: { result: { rest_id: '987654321', core: { screen_name: 'example' } } } },
          }),
        };
      }
      if (url.toString().includes('Viewer')) {
        return {
          ok: true,
          status: 200,
          headers: {},
          body: JSON.stringify({
            data: { viewer: { user_results: { result: { rest_id: '1', core: { screen_name: 'example' } } } } },
          }),
        };
      }
      if (url.toString().includes('main.')) {
        return {
          ok: true,
          status: 200,
          headers: {},
          body: 'queryId:"SEARCHQID",operationName:"SearchTimeline",operationType:"query",'
            + 'metadata:{featureSwitches:["feature_a"]}'
            + 'queryId:"USERQID",operationName:"UserMedia",operationType:"query",'
            + 'metadata:{featureSwitches:["feature_a"]}'
            + 'queryId:"LOOKUPQID",operationName:"UserByScreenName",operationType:"query",'
            + 'metadata:{featureSwitches:["feature_a"]}'
            + 'queryId:"VIEWERQID",operationName:"Viewer",operationType:"query",'
            + 'metadata:{featureSwitches:["feature_a"]}',
        };
      }
      return {
        ok: true,
        status: 200,
        headers: {},
        body: JSON.stringify(TIMELINE_JSON),
      };
    },
    close() {},
  };
  const jar = new CookieJar({ autoSave: false, now: () => 1_000_000 });
  jar.import('auth_token=aaa; ct0=csrf');
  const config = normalizeConfig({ x: { mode: 'direct', minIntervalMs: 0 } });
  const direct = new XDirectProvider({
    config,
    logger: null,
    cookies: jar,
    transport: fakeTransport,
    opStore: createOpStore(new MemoryStore()),
    now: () => 1_000_000,
  });

  const health = await direct.healthCheck({ freshShell: true });
  assert(health.ok && health.engine === 'direct', 'direct provider health check succeeds offline');
  assert(health.loggedIn === true, 'direct provider reports the login');
  assert(health.screenName === 'example', 'direct provider verifies the account during health');

  const search = await direct.searchVideos({ query: 'cats filter:videos', cursor: '' });
  assert(search.items.length === 1 && search.cursor === 'CURSOR-ONE', 'search parses through the direct provider');

  const apiCall = calls.find(call => call.url.includes('/i/api/graphql/SEARCHQID/SearchTimeline'));
  assert(apiCall && apiCall.options.headers['x-client-transaction-id'], 'GraphQL request is signed');
  assert(apiCall.options.headers['x-csrf-token'] === 'csrf', 'GraphQL request carries ct0');
  assert(apiCall.options.headers.authorization.startsWith('Bearer '), 'GraphQL request carries the bearer');
  assert(apiCall.options.headers.cookie.includes('auth_token=aaa'), 'GraphQL request carries the cookie header');
  assert(apiCall.url.includes('filter%3Avideos'), 'search adds the videos filter');

  const tweet = await direct.fetchTweet({ tweetId: '1234567890' });
  assert(tweet.id === '1234567890', 'fetchTweet parses a single tweet');
  assert(!calls.some(call => call.url.includes('syndication')), 'successful GraphQL bypasses syndication');
  config.proxy = { url: 'http://127.0.0.1:7890', scope: 'all', sites: { x: 'direct' } };
  const browser = new XBrowserProvider({ config, cookies: jar });
  assert(direct.proxyFor(new URL('https://x.com/home')) === '' && browser.proxyForBrowser() === '',
    'explicit X direct beats global all for both engines');
  assert(direct.proxyFor(new URL('https://cdn.syndication.twimg.com/tweet-result')) === '',
    'public X fallback also follows the direct policy');
  assert(browser.loadXapiSource().includes('XRF_API'), 'daemon browser reads its local xapi asset');
  config.proxy.sites.x = 'proxy';
  assert(browser.proxyForBrowser() === config.proxy.url && direct.proxyFor(new URL('https://x.com/home')) === config.proxy.url,
    'both X engines see proxy changes');
  const originalGql = direct.gql;
  const originalFallback = direct.syndicationFallback;
  direct.gql = async () => { throw new XError('rate_limited', 'fixture'); };
  direct.syndicationFallback = async (id, reason) => ({ id, fallback: reason.code });
  assert((await direct.fetchTweet({ tweetId: tweet.id })).fallback === 'rate_limited', 'rate limits still fall back');
  direct.gql = async () => ({ data: { tweetResult: { result: { __typename: 'TweetUnavailable', reason: 'Protected' } } } });
  let rejected;
  try { await direct.fetchTweet({ tweetId: tweet.id }); } catch (error) { rejected = error.code; }
  assert(rejected === 'auth_required', 'protected tweet is classified before legacy parsing');
  direct.gql = originalGql;
  direct.syndicationFallback = originalFallback;


  const related = await direct.fetchRelated({ seedId: '1234567890', seedHandle: 'example' });
  assert(related.items.length === 1, 'fetchRelated parses a timeline');

  const media = await direct.userMedia({ handle: 'example' });
  assert(media.items.length === 1, 'userMedia parses a timeline');

  const mediaCall = calls.find(call => call.url.includes('/i/api/graphql/USERQID/UserMedia'));
  assert(mediaCall && mediaCall.url.includes('userId'), 'userMedia sends the resolved user id, not the handle');
  assert(mediaCall.url.includes('987654321'), 'userMedia uses the id returned by UserByScreenName');

  await direct.userMedia({ handle: 'example' });
  const lookups = calls.filter(call => call.url.includes('/UserByScreenName'));
  assert(lookups.length === 1, 'the screen name → user id lookup is cached');

  // When the lookup is refused, the author timeline still comes from search.
  direct.userIdCache.clear();
  const realRequest = direct.request.bind(direct);
  direct.request = async (url, options) => {
    if (String(url).includes('UserByScreenName')) {
      return { ok: false, status: 404, headers: {}, body: 'not found' };
    }
    return realRequest(url, options);
  };
  const fallback = await direct.userMedia({ handle: 'example' });
  assert(fallback.items.length === 1, 'a failed user lookup falls back to search');
  const searchFallback = calls.filter(call => call.url.includes('/SearchTimeline'))
    .some(call => call.url.includes('from%3Aexample'));
  assert(searchFallback, 'the fallback query targets the author');
  direct.request = realRequest;
}

// ---------------------------------------------------------------------------
// 8. Headless provider: UserMedia fallback
// ---------------------------------------------------------------------------

{
  const config = normalizeConfig({ x: { mode: 'auto' } });
  const jar = new CookieJar({ autoSave: false, now: () => 1_000_000 });
  jar.import('auth_token=aaa; ct0=csrf');
  const provider = new XBrowserProvider({ config, logger: null, cookies: jar, dataDir: '.' });

  const seen = [];
  provider.callRaw = async (method, args) => {
    seen.push({ method, args });
    if (method === 'userMedia') {
      throw new XError('browser_eval_failed', 'XApiError: must be defined');
    }
    return { items: [{ id: '1' }], cursor: 'NEXT' };
  };
  const page = await provider.userMedia({ handle: 'example', cursor: '' });
  assert(page.items.length === 1 && page.cursor === 'NEXT', 'browser userMedia falls back to search');
  assert(seen[1].method === 'searchVideos', 'the fallback calls the search API');
  assert(seen[1].args[0] === 'from:example filter:videos', 'the fallback query targets the author');

  provider.callRaw = async () => ({ items: [], cursor: '' });
  const direct = await provider.userMedia({ handle: 'example', cursor: '' });
  assert(direct.items.length === 0, 'browser userMedia uses the timeline when it works');
}

// ---------------------------------------------------------------------------
// 9. Hybrid routing
// ---------------------------------------------------------------------------

function fakeDirect(behavior) {
  const state = { calls: 0, health: 0, closed: 0 };
  return {
    state,
    async fetchTweet() {
      state.calls += 1;
      throw behavior.error;
    },
    async healthCheck() {
      state.health += 1;
      return behavior.health ? behavior.health() : { ok: true, engine: 'direct' };
    },
    async close() {
      state.closed += 1;
    },
  };
}

function fakeBrowser(behavior = {}) {
  const state = { calls: 0, closed: 0 };
  return {
    state,
    async fetchTweet(input) {
      state.calls += 1;
      if (behavior.error) throw behavior.error;
      return { id: input.tweetId, screenName: 'browser', video: { url: 'https://video' } };
    },
    async healthCheck() {
      return behavior.health || { ok: true, engine: 'browser' };
    },
    async close() {
      state.closed += 1;
    },
  };
}

{
  const config = normalizeConfig({ x: { mode: 'auto', probeIntervalMs: 60_000 } });
  const direct = fakeDirect({ error: new XError('x_blocked', 'blocked') });
  const browser = fakeBrowser();
  const hybrid = new HybridXProvider({ config, logger: null, direct, browser });

  const item = await hybrid.fetchTweet({ tweetId: '42' });
  assert(item.screenName === 'browser', 'a block degrades to the browser engine');
  assert(hybrid.state().engine === 'browser', 'the router stays on the browser engine');
  await hybrid.fetchTweet({ tweetId: '43' });
  assert(direct.state.calls === 1 && browser.state.calls === 2,
    'later calls go straight to the browser until the probe succeeds');

  direct.health = 1;
  const probe = await hybrid.probe();
  assert(probe.ok && hybrid.state().engine === 'direct', 'a successful probe returns to direct');
  assert(browser.state.closed === 1, 'the browser is closed after recovery');
  await hybrid.close();
}

{
  const config = normalizeConfig({ x: { mode: 'auto' } });
  const direct = fakeDirect({ error: new XError('auth_expired', 'no login') });
  const browser = fakeBrowser();
  const hybrid = new HybridXProvider({ config, logger: null, direct, browser });
  let code = '';
  try {
    await hybrid.fetchTweet({ tweetId: '42' });
  } catch (error) {
    code = error.code;
  }
  assert(code === 'auth_expired', 'auth_expired is returned unchanged');
  assert(browser.state.calls === 0, 'auth_expired does not start a browser');
  assert(hybrid.state().engine === 'direct', 'auth_expired does not change engines');
  await hybrid.close();
}

{
  const config = normalizeConfig({ x: { mode: 'auto' } });
  const direct = fakeDirect({ error: new XError('rate_limited', 'slow down') });
  const browser = fakeBrowser();
  const hybrid = new HybridXProvider({ config, logger: null, direct, browser });
  let code = '';
  try {
    await hybrid.fetchTweet({ tweetId: '42' });
  } catch (error) {
    code = error.code;
  }
  assert(code === 'rate_limited' && browser.state.calls === 0, 'rate_limited does not degrade');
  await hybrid.close();
}

{
  const config = normalizeConfig({ x: { mode: 'browser' } });
  const direct = fakeDirect({ error: new XError('x_blocked', 'blocked') });
  const browser = fakeBrowser();
  const hybrid = new HybridXProvider({ config, logger: null, direct, browser });
  const item = await hybrid.fetchTweet({ tweetId: '42' });
  assert(item.screenName === 'browser' && direct.state.calls === 0, 'browser mode never calls the direct engine');
  await hybrid.close();
}

{
  const config = normalizeConfig({ x: { mode: 'auto' } });
  const direct = fakeDirect({ error: new XError('x_blocked', 'blocked') });
  const browser = fakeBrowser({ error: new XError('browser_missing', 'no Edge') });
  const hybrid = new HybridXProvider({ config, logger: null, direct, browser });
  let code = '';
  try {
    await hybrid.fetchTweet({ tweetId: '42' });
  } catch (error) {
    code = error.code;
  }
  assert(code === 'x_blocked', 'a missing fallback surfaces the original direct error');
  assert(hybrid.state().engine === 'direct', 'a missing browser does not stay selected');
  await hybrid.close();
}

// ---------------------------------------------------------------------------
// 10. Browser preference (Chrome before Edge)
// ---------------------------------------------------------------------------

{
  const windows = candidateBrowserPaths({
    platform: 'win32',
    env: {
      PROGRAMFILES: 'C:\\Program Files',
      'PROGRAMFILES(X86)': 'C:\\Program Files (x86)',
      LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local',
    },
    home: 'C:\\Users\\u',
  });
  const chromeIndexes = windows.map((item, index) => (/chrome\.exe$/i.test(item) ? index : -1)).filter(i => i >= 0);
  const edgeIndexes = windows.map((item, index) => (/msedge\.exe$/i.test(item) ? index : -1)).filter(i => i >= 0);
  assert(chromeIndexes[0] === 0, 'Chrome is the first Windows candidate');
  assert(Math.max(...chromeIndexes) < Math.min(...edgeIndexes),
    'Chrome is preferred over Edge across every install root');

  const mac = candidateBrowserPaths({ platform: 'darwin', env: {}, home: '/Users/u' });
  assert(/Google Chrome/.test(mac[0]) && mac.findIndex(item => /Edge/.test(item)) === 1,
    'Chrome is preferred over Edge on macOS');

  const linux = candidateBrowserPaths({ platform: 'linux', env: {}, home: '/home/u' });
  assert(/google-chrome$/.test(linux[0]), 'Chrome is preferred over Edge on Linux');
}

// ---------------------------------------------------------------------------
// 11. Headless user agent (derived, consistent with client hints)
// ---------------------------------------------------------------------------

{
  const product = 'Chrome/158.0.8127.36';
  const ua = desktopUserAgent(product, 'win32');
  assert(/Chrome\/158\.0\.0\.0 /.test(ua), 'UA string uses the reduced major version');
  assert(!/Headless/i.test(ua), 'headless marker is removed from the UA');
  const metadata = userAgentMetadata(product);
  assert(metadata.fullVersion === '158.0.8127.36', 'client hints keep the full version');
  const chromeBrands = metadata.brands.filter(brand => /Chrome|Chromium/i.test(brand.brand));
  assert(chromeBrands.length === 2 && chromeBrands.every(brand => brand.version === '158'),
    'brand hints match the UA major');
  assert(desktopUserAgent('unknown') === '', 'an unknown product yields no override');
}

// ---------------------------------------------------------------------------
// 12. Error taxonomy
// ---------------------------------------------------------------------------

{
  assert(isDegradableError(new XError('x_blocked', '')), 'x_blocked degrades');
  assert(isDegradableError(new XError('shell_parse_failed', '')), 'shell_parse_failed degrades');
  assert(isDegradableError(new XError('browser_required', '')), 'browser_required degrades');
  assert(!isDegradableError(new XError('auth_expired', '')), 'auth_expired does not degrade');
  assert(!isDegradableError(new XError('rate_limited', '')), 'rate_limited does not degrade');
  assert(!isDegradableError(new XError('network', '')), 'network errors do not degrade');
  assert(!isDegradableError(null), 'a missing error is not degradable');
}

console.log(`daemon-x-check: ${passed} assertions passed`);
