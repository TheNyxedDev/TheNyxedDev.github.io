/* global UVServiceWorker */
// The service worker layer of a visitor's proxy. It handles everything under /uv/service/:
// decrypts the address in the path, fetches it through the relay, and rewrites what comes back.
importScripts('/uv/uv.bundle.js', '/codec.js', '/uv/uv.config.js', '/uv/uv.sw.js');

const uv = new UVServiceWorker();

// The page leaves this browser's key in the cache before starting the worker.
async function loadKey() {
  if (!self.orbitKey) {
    const saved = await (await caches.open('orbit-proxy')).match('/uv/__orbit-key');
    if (!saved) throw new Error('Start the proxy again from Orbit.');
    self.orbitKey = await saved.text();
  }
  return self.orbitKey;
}

// In Tor mode pages also lose the features that connect without passing through this worker.
const usesTor = async () => Boolean(await (await caches.open('orbit-proxy')).match('/uv/__orbit-tor'));
const NO_DIRECT = `;for (const name of ['RTCPeerConnection', 'webkitRTCPeerConnection', 'RTCDataChannel', 'WebTransport', 'WebSocketStream']) { try { Object.defineProperty(self, name, { value: undefined, configurable: false }); } catch {} }`;

// Animated page changes crash Chrome and Edge outright in a framed page (YouTube uses them).
// Sites already manage without: older browsers don't have the feature.
// And a site's own top page has no frame around it as far as it can tell. Without this, scripts
// that climb from frame to frame (ads do) never reach the top, and the page freezes.
const NO_CRASH = `;if (self.Document) {
  delete Document.prototype.startViewTransition;
  let inside = false;
  try { inside = parent !== self && parent.location.pathname.startsWith('/uv/service/'); } catch {}
  if (!inside) Object.defineProperty(self, 'frameElement', { configurable: true, get: () => null });
}`;

// Proxied pages and their workers load the codec and config from here, with the key filled in.
async function configScript() {
  const key = await loadKey();
  const [codec, config] = await Promise.all(['/codec.js', '/uv/uv.config.js'].map(async (file) => (await fetch(file)).text()));
  return new Response(`${codec}\n;self.orbitKey = ${JSON.stringify(key)};\n${config}\n${NO_CRASH}${await usesTor() ? NO_DIRECT : ''}`, {
    headers: { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

// Some addresses on a page escape the rewriting: scripts that a game loads by path end up pointing
// at Orbit, and media can point straight at the other site. Every request a proxied page makes
// still comes through here, so those are sent the same way as the rest.
const OWN = /^\/(uv\/(?!service\/)|baremux\/|codec\.js$)/;
async function rescue(event) {
  const { request } = event;
  const client = await self.clients.get(event.clientId);
  const { prefix, encodeUrl, decodeUrl } = self.__uv$config;
  const from = client && new URL(client.url);
  if (!from || !from.pathname.startsWith(prefix)) return fetch(request);
  await loadKey();
  const page = decodeUrl(from.pathname.slice(prefix.length) + from.search);
  // With the relay on Orbit's server, the site's address sits behind the relay's.
  const [, relay = '', site] = page.match(/^(http:\/\/127\.0\.0\.1:\d+\/[a-z0-9]{32}[^/]*\/)?(https?:\/\/.+)$/i) || [];
  if (!site) return Response.error();
  const url = new URL(request.url);
  const real = url.origin === location.origin ? new URL(url.pathname + url.search, site).href : url.href;
  const body = ['GET', 'HEAD'].includes(request.method) ? undefined : await request.arrayBuffer();
  const copy = new Request(location.origin + prefix + encodeUrl(relay + real), {
    method: request.method, headers: request.headers, body, credentials: 'include', mode: 'same-origin', referrer: client.url,
  });
  return load({ request: copy, clientId: event.clientId });
}

// In Tor mode a page may only open frames and live connections that come back through this
// worker. Anything that slipped past the rewriting would show the site the visitor's own address.
const SEAL = "frame-src 'self' blob: data:; connect-src 'self' http: https: blob: data:; form-action 'self'";
async function sealed(request, response) {
  if (!['document', 'iframe', 'frame'].includes(request.destination) || !(await usesTor())) return response;
  const headers = new Headers(response.headers);
  headers.set('Content-Security-Policy', SEAL);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

/* ---------- Ending old requests ---------- */
// A request whose connection has gone never finishes, and the browser won't move to a new version
// of this worker while one is open. Each start ends whatever is left from before.
let current = new AbortController();
function load(event) {
  const { signal } = current;
  return Promise.race([
    uv.fetch(event),
    new Promise((_, failed) => signal.addEventListener('abort', () => failed(new Error('The proxy was restarted.')), { once: true })),
  ]);
}

/* ---------- Workers ---------- */
// Two corrections to how the engine sets workers up. Many games draw in one.
//  - It uses importScripts(), which workers made of modules refuse, so they stopped on their first
//    line. The same files are imported instead.
//  - It posts its own first message to every worker, and the site's code saw it too. Some stop at
//    a message they don't know. The engine's listener comes first, so it can end there.
const QUIET = ";self.addEventListener('message', (e) => { if (e.data && e.data.__uv$type === 'baremuxinit') e.stopImmediatePropagation(); });";
async function fixWorker(request, response) {
  if (request.destination !== 'worker' || response.status !== 200) return response;
  const headers = new Headers(response.headers);
  headers.delete('content-length');
  const text = await response.text();
  const start = /^if \(!self\.__uv\) \{\s*([\s\S]*?)\s*importScripts\(([^)]*)\);\s*\}\n/.exec(text);
  if (!start) return new Response(text, { status: 200, headers });
  const rest = text.slice(start[0].length);
  // Browsers ask for both kinds in the same way. Only modules have import lines, and by now those
  // name addresses under /uv/service/.
  const isModule = /\bimport\s*(?:[\w$*{},\s]+from\s*)?["'][^"']*\/uv\/service\//.test(rest);
  const data = (code) => `data:text/javascript,${encodeURIComponent(code)}`;
  const setup = isModule
    ? [data(start[1]), ...JSON.parse(`[${start[2]}]`), data(QUIET)].map((file) => `import ${JSON.stringify(file)};`).join('')
    : `${start[0]}${QUIET}\n`;
  return new Response(setup + rest, { status: 200, headers });
}

/* ---------- Kept files ---------- */
// Scripts, styles, fonts and pictures that a site says may be reused are kept, already rewritten,
// in this worker's memory until the proxy is stopped. That saves fetching and processing them
// again on every page, and nothing is written to disk.
const REUSABLE = new Set(['script', 'style', 'font', 'image', 'worker']);
const ROOM = 80e6;
const kept = new Map(); // use and address -> { body, headers, until }, the least recently used first
let used = 0;
function drop(url) {
  used -= kept.get(url)?.body.byteLength || 0;
  kept.delete(url);
}
function lifetime(headers) {
  const rule = headers.get('cache-control') || '';
  if (/no-store|no-cache|private/i.test(rule) || /cookie|authorization|\*/i.test(headers.get('vary') || '')) return 0;
  const age = Number(/max-age=(\d+)/i.exec(rule)?.[1]) || 0;
  return age < 300 ? 0 : Math.min(age, 86400) * 1000;
}
async function serve(event) {
  const { request } = event;
  // The same file is prepared differently for a page and for a worker.
  const url = `${request.destination} ${request.url}`;
  const reusable = request.method === 'GET' && REUSABLE.has(request.destination) && !request.headers.has('range') && !/no-cache|reload|no-store/.test(request.cache);
  if (!reusable) return load(event);
  const found = kept.get(url);
  if (found && found.until > Date.now()) {
    kept.delete(url);
    kept.set(url, found);
    return new Response(found.body, { headers: found.headers });
  }
  const response = await fixWorker(request, await load(event));
  const life = response.status === 200 ? lifetime(response.headers) : 0;
  if (!life) return response;
  const body = await response.arrayBuffer();
  const headers = [...response.headers];
  if (body.byteLength < ROOM / 4) {
    drop(url);
    kept.set(url, { body, headers, until: Date.now() + life });
    used += body.byteLength;
    for (const oldest of kept.keys()) {
      if (used <= ROOM) break;
      drop(oldest);
    }
  }
  return new Response(body, { headers });
}

// Each start uses a new connection (standard or Tor). The page waits for this answer, so nothing
// is ever sent over the connection from an earlier start.
self.addEventListener('message', (event) => {
  if (event.data === 'orbit-end') {
    current.abort();
    current = new AbortController();
    kept.clear();
    used = 0;
  }
  if (event.data !== 'orbit-new-connection') return;
  uv.bareClient = new self.Ultraviolet.BareClient(event.ports[1]);
  event.ports[0].postMessage('ok');
});

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));
self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (url.origin === location.origin && url.pathname === '/uv/uv.config.js') event.respondWith(configScript());
  else if (uv.route(event)) event.respondWith(loadKey().then(() => serve(event)).then((response) => sealed(event.request, response)));
  else if (event.clientId && /^https?:$/.test(url.protocol) && event.request.mode !== 'navigate' && !(url.origin === location.origin && OWN.test(url.pathname))) {
    event.respondWith(rescue(event).catch(() => Response.error()));
  }
});
