// Sends the proxy's requests through Tor, from inside the visitor's own browser:
//   this browser -> Snowflake bridge -> Tor relays -> the website
// Orbit's server takes no part. Runs in BareMux's shared worker, so every tab uses one connection.
//
// The Tor client (webtor-rs, with fixes in vendor/webtor) has had no security audit. It provides
// plain streams; the HTTP and WebSocket parts are here.

// The client looks for a window, which workers don't have.
if (typeof Window === 'undefined') {
  self.Window = class { static [Symbol.hasInstance](value) { return value === self; } };
}
// It fetches its list of relays from a page that no longer exists. Orbit serves a copy.
const LISTS = /^https:\/\/(?:igor53627|privacy-ethereum)\.github\.io\/webtor-rs\/(consensus|microdescriptors)\.txt\.br$/;
const plainFetch = self.fetch.bind(self);
self.fetch = (input, options) => {
  const list = String(input?.url || input).match(LISTS);
  return list ? plainFetch(`/tor/list/${list[1]}`) : plainFetch(input, options);
};

const within = (promise, ms, message) => new Promise((done, failed) => {
  const timer = setTimeout(() => failed(new Error(message)), ms);
  promise.then(done, failed).finally(() => clearTimeout(timer));
});

/* ---------- The connection to Tor ---------- */
let library = null;
let link = null; // { ready, client, dead, failures }

// The client opens its own socket. This tells which attempt a socket belongs to, so that losing
// the bridge is noticed at once.
let opening = null;
const PlainSocket = self.WebSocket;
self.WebSocket = class extends PlainSocket {
  constructor(...args) {
    super(...args);
    const mine = opening;
    if (!mine) return;
    opening = null;
    this.addEventListener('close', () => mine.lost());
    mine.opened();
  }
};

const shut = (client) => { try { client?.close?.()?.catch?.(() => {}); } catch { /* already closed */ } };

function attempt(lib) {
  const mine = { client: null, dead: false, unwanted: false };
  mine.lost = () => { mine.dead = true; mine.onlost?.(); };
  const socket = new Promise((done) => { mine.opened = done; });
  opening = mine;
  mine.ready = (async () => {
    const creating = lib.TorClient.create(new lib.TorClientOptions('wss://snowflake.torproject.net/').withConnectionTimeout(9000).withCircuitTimeout(25000));
    creating.then((client) => { mine.client = client; if (mine.unwanted) shut(client); }, () => {});
    const client = await within(creating, 10000, 'No bridge answered');
    await within(client.waitForCircuit(), 10000, 'No relay answered');
    if (mine.dead) throw new Error('The bridge went away');
    return mine;
  })();
  mine.ready.catch(() => {});
  mine.drop = () => { mine.unwanted = true; shut(mine.client); };
  mine.started = Promise.race([socket, mine.ready.catch(() => {}), new Promise((done) => setTimeout(done, 1500))]);
  return mine;
}

// How fast everything is depends mostly on the connection to the bridge, and some are several
// times slower than others. The slow ones also take longer to set up, so two are opened, the
// first to be ready is kept and the other is closed.
async function join(link) {
  library ||= import('/tor/webtor_wasm.js').then(async (lib) => { await lib.default(); return lib; });
  const lib = await library;
  let problem;
  // A bridge or relay is sometimes down; another round picks different ones.
  for (let round = 0; round < 5; round += 1) {
    const first = attempt(lib);
    await first.started;
    const both = [first, attempt(lib)];
    try {
      const best = await Promise.any(both.map((one) => one.ready));
      both.forEach((one) => { if (one !== best) one.drop(); });
      best.onlost = () => { link.dead = true; };
      link.dead = best.dead;
      link.client = best.client;
      return best.client;
    } catch (err) {
      problem = err.errors?.[0] || err;
      both.forEach((one) => one.drop());
    }
  }
  throw new Error(`Could not connect to Tor. This network may block it. (${String(problem?.message || problem).slice(0, 120)})`);
}

function tor() {
  if (!link || link.dead || link.failures > 7) {
    const old = link;
    if (old?.client) setTimeout(() => shut(old.client), 60000);
    const mine = { client: null, dead: false, failures: 0 };
    mine.ready = join(mine);
    mine.ready.catch(() => { mine.dead = true; });
    link = mine;
  }
  return link;
}

/* ---------- Streams ---------- */
// Received data waits here until it is read. When a lot is waiting, the sender is held back.
class Wire {
  chunks = [];
  size = 0;
  ended = false;
  problem = '';
  wake = null;
  room = null;

  static async open(key, host, port, tls) {
    const wire = new Wire();
    const using = tor();
    const client = await using.ready;
    try {
      wire.stream = await client.openStream(key, host, port, tls, (data) => wire.take(data), (problem) => wire.end(problem));
      using.failures = 0;
    } catch (err) {
      // Only trouble with Tor itself counts against the connection, not a site that is down.
      const reason = String(err?.message || err).slice(0, 200);
      if (/channel closed/i.test(reason)) using.dead = true;
      if (/timed out|channel|circuit/i.test(reason) && !/tls/i.test(reason)) using.failures += 1;
      throw Object.assign(new Error(reason), { refused: /refused|no route/i.test(reason), lookup: /dns|resolve/i.test(reason) });
    }
    return wire;
  }

  take(data) {
    this.chunks.push(data);
    this.size += data.length;
    this.wake?.();
    return this.size > 2e6 ? new Promise((go) => { this.room = go; }) : undefined;
  }

  end(problem) {
    this.ended = true;
    this.problem = problem;
    this.wake?.();
  }

  async read() {
    while (!this.chunks.length) {
      if (this.ended) return null;
      await new Promise((go) => { this.wake = go; });
      this.wake = null;
    }
    const chunk = this.chunks.shift();
    this.size -= chunk.length;
    if (this.size < 1e6 && this.room) { this.room(); this.room = null; }
    return chunk;
  }

  // Puts back what was read too far.
  unread(chunk) {
    if (!chunk.length) return;
    this.chunks.unshift(chunk);
    this.size += chunk.length;
  }

  async readUntil(mark, limit) {
    let got = new Uint8Array(0);
    for (;;) {
      const chunk = await this.read();
      if (!chunk) return null;
      const from = Math.max(0, got.length - mark.length);
      const joined = new Uint8Array(got.length + chunk.length);
      joined.set(got);
      joined.set(chunk, got.length);
      got = joined;
      for (let i = from; i + mark.length <= got.length; i += 1) {
        if (!mark.every((byte, k) => got[i + k] === byte)) continue;
        this.unread(got.subarray(i + mark.length));
        return got.subarray(0, i);
      }
      if (got.length > limit) throw new Error('The site sent something that is not a web page.');
    }
  }

  send(data) { return this.stream.send(data); }

  close() {
    this.ended = true;
    this.room?.();
    this.wake?.();
    try { this.stream.close(); } catch { /* already closed */ }
  }
}

/* ---------- HTTP ---------- */
const AT_ONCE = 8; // connections to one site at a time
const IDLE = 25000; // how long a finished connection is kept for the next request
const sites = new Map(); // "circuit|origin" -> { open, idle, waiting }
const LINE = [13, 10];
const BLANK = [13, 10, 13, 10];
const text = new TextDecoder('latin1');
const SKIP = /^(host|connection|content-length|accept-encoding|transfer-encoding|keep-alive|upgrade|te|trailer|proxy-.*)$/i;

async function borrow(key, url, fresh) {
  const id = `${key}|${url.origin}`;
  let site = sites.get(id);
  if (!site) sites.set(id, site = { open: 0, idle: [], waiting: [] });
  if (site.open >= AT_ONCE) await new Promise((go) => site.waiting.push(go));
  site.open += 1;
  let kept = false;
  const release = (wire, reuse) => {
    if (kept) return;
    kept = true;
    site.open -= 1;
    if (reuse && !wire.ended) {
      site.idle.push(wire);
      wire.timer = setTimeout(() => {
        site.idle = site.idle.filter((w) => w !== wire);
        wire.close();
      }, IDLE);
    } else wire?.close();
    site.waiting.shift()?.();
  };
  while (!fresh && site.idle.length) {
    const wire = site.idle.pop();
    clearTimeout(wire.timer);
    if (!wire.ended) return { wire, release, used: true };
  }
  try {
    const tls = url.protocol === 'https:' || url.protocol === 'wss:';
    return { wire: await Wire.open(key, url.hostname.replace(/^\[|\]$/g, ''), Number(url.port) || (tls ? 443 : 80), tls), release, used: false };
  } catch (err) {
    release(null, false);
    throw err;
  }
}

async function readHead(wire) {
  for (;;) {
    const head = await wire.readUntil(BLANK, 256 * 1024);
    if (!head) throw new Error(wire.problem || 'The site closed the connection.');
    const [first, ...lines] = text.decode(head).split('\r\n');
    const status = Number(/^HTTP\/1\.[01] (\d{3})/.exec(first)?.[1]);
    if (!status) throw new Error('The site sent something that is not a web page.');
    if (status >= 100 && status < 200 && status !== 101) continue;
    const headers = {};
    for (const line of lines) {
      const at = line.indexOf(':');
      if (at < 1) continue;
      const name = line.slice(0, at).trim().toLowerCase();
      const value = line.slice(at + 1).trim();
      if (!(name in headers)) headers[name] = value;
      else if (name === 'set-cookie') headers[name] = [].concat(headers[name], value);
      else headers[name] += `, ${value}`;
    }
    return { status, statusText: first.slice(13), headers };
  }
}

// The pieces of a reply's body. Finishing normally leaves the connection ready for another request.
async function* pieces(wire, method, { status, headers }) {
  if (method === 'HEAD' || status === 204 || status === 304) return;
  if (/chunked/i.test(headers['transfer-encoding'] || '')) {
    for (;;) {
      const line = await wire.readUntil(LINE, 4096);
      const size = line && parseInt(text.decode(line), 16);
      if (line === null || Number.isNaN(size)) throw new Error('The reply was cut off.');
      if (!size) {
        for (;;) {
          const trailer = await wire.readUntil(LINE, 65536);
          if (!trailer?.length) return;
        }
      }
      yield* exactly(wire, size);
      await wire.readUntil(LINE, 2);
    }
  }
  if (headers['content-length'] !== undefined) yield* exactly(wire, Number(headers['content-length']) || 0);
  else for (let chunk = await wire.read(); chunk; chunk = await wire.read()) yield chunk;
}

async function* exactly(wire, left) {
  while (left > 0) {
    const chunk = await wire.read();
    if (!chunk) throw new Error('The reply was cut off.');
    if (chunk.length > left) wire.unread(chunk.subarray(left));
    const part = chunk.length > left ? chunk.subarray(0, left) : chunk;
    left -= part.length;
    yield part;
  }
}

async function exchange(key, method, url, headers, body, fresh) {
  const { wire, release, used } = await borrow(key, url, fresh);
  try {
    const lines = [`${method} ${url.pathname}${url.search} HTTP/1.1`, `Host: ${url.host}`, ...headers.map(([name, value]) => `${name}: ${value}`), 'Connection: keep-alive'];
    if (body || !/^(GET|HEAD|OPTIONS)$/.test(method)) lines.push(`Content-Length: ${body?.length || 0}`);
    const head = new TextEncoder().encode(`${lines.join('\r\n')}\r\n\r\n`);
    const all = new Uint8Array(head.length + (body?.length || 0));
    all.set(head);
    if (body) all.set(body, head.length);
    wire.send(all);
    const reply = await within(readHead(wire), 30000, 'The site did not answer in time.');
    const keep = wire.stream.duplex && !/close/i.test(reply.headers.connection || '')
      && (reply.headers['content-length'] !== undefined || /chunked/i.test(reply.headers['transfer-encoding'] || '') || [204, 304].includes(reply.status) || method === 'HEAD');
    const source = pieces(wire, method, reply);
    let done = false;
    const finish = (reuse) => { if (!done) { done = true; release(wire, reuse); } };
    reply.body = new ReadableStream({
      async pull(controller) {
        try {
          const { done: over, value } = await source.next();
          if (!over) return controller.enqueue(value);
          finish(keep);
          controller.close();
        } catch (err) {
          finish(false);
          controller.error(err);
        }
      },
      cancel() { finish(false); },
    }, { highWaterMark: 1 });
    return reply;
  } catch (err) {
    release(wire, false);
    throw Object.assign(err, { used });
  }
}

/* ---------- Circuits ---------- */
// Everything a page loads shares the circuit of the site being visited, as in Tor Browser.
// "New route" on the page gives one site a new circuit, and so a different exit, as in Tor Browser.
const renewed = new Map(); // site -> how many times
const siteOf = (host) => host.replace(/^www\./, '');
try {
  new BroadcastChannel('orbit-tor').onmessage = ({ data }) => {
    if (data?.type !== 'new-route' || typeof data.host !== 'string') return;
    const site = siteOf(data.host);
    renewed.set(site, (renewed.get(site) || 0) + 1);
  };
} catch { /* no channel: the button does nothing */ }

function circuitFor(url, headers) {
  const from = headers.find(([name]) => /^(referer|origin)$/i.test(name))?.[1];
  let host;
  try { host = new URL(from).hostname; } catch { host = url.hostname; }
  const times = renewed.get(siteOf(host));
  return times ? `${host}#${times}` : host;
}

const listHeaders = (headers) => Object.entries(headers)
  .filter(([name]) => !SKIP.test(name))
  .map(([name, value]) => [name, String(Array.isArray(value) ? value.join(', ') : value).replace(/[\r\n]+/g, ' ')]);

/* ---------- WebSockets ---------- */
function frame(opcode, data) {
  const long = data.length > 65535 ? 8 : data.length > 125 ? 2 : 0;
  const out = new Uint8Array(6 + long + data.length);
  const view = new DataView(out.buffer);
  out[0] = 0x80 | opcode;
  out[1] = 0x80 | (long === 8 ? 127 : long === 2 ? 126 : data.length);
  if (long === 2) view.setUint16(2, data.length);
  if (long === 8) view.setBigUint64(2, BigInt(data.length));
  const mask = crypto.getRandomValues(new Uint8Array(4));
  out.set(mask, 2 + long);
  for (let i = 0; i < data.length; i += 1) out[6 + long + i] = data[i] ^ mask[i & 3];
  return out;
}

async function readExactly(wire, size) {
  const out = new Uint8Array(size);
  let at = 0;
  for await (const part of exactly(wire, size)) { out.set(part, at); at += part.length; }
  return out;
}

async function live(wire, onmessage) {
  let parts = [];
  let kind = 0;
  for (;;) {
    const [a, b] = await readExactly(wire, 2);
    let size = b & 127;
    if (size === 126) size = new DataView((await readExactly(wire, 2)).buffer).getUint16(0);
    else if (size === 127) size = Number(new DataView((await readExactly(wire, 8)).buffer).getBigUint64(0));
    if (size > 64e6) throw new Error('That message is too large.');
    const mask = b & 128 ? await readExactly(wire, 4) : null;
    const data = await readExactly(wire, size);
    if (mask) data.forEach((byte, i) => { data[i] = byte ^ mask[i & 3]; });
    const opcode = a & 15;
    if (opcode === 8) return size >= 2 ? [data[0] * 256 + data[1], new TextDecoder().decode(data.subarray(2))] : [1005, ''];
    if (opcode === 9) wire.send(frame(10, data));
    if (opcode > 7) continue;
    if (opcode) kind = opcode;
    parts.push(data);
    if (!(a & 128)) continue;
    const whole = parts.length === 1 ? parts[0] : new Uint8Array(await new Blob(parts).arrayBuffer());
    parts = [];
    onmessage(kind === 1 ? new TextDecoder().decode(whole) : whole.buffer);
  }
}

export default class TorTransport {
  ready = false;

  async init() {
    const client = await tor().ready;
    this.ready = true;
    // Opening anything starts the spare routes, so there is a choice by the time a site is picked.
    client.openStream('warm-up', 'example.com', 80, false, () => {}, () => {}).then((stream) => stream.close(), () => {});
  }

  meta() { return {}; }

  async request(remote, method, body, headers, signal) {
    const url = new URL(remote);
    const list = listHeaders(headers);
    if (!list.some(([name]) => /^user-agent$/i.test(name))) list.push(['User-Agent', navigator.userAgent]);
    if (!list.some(([name]) => /^accept$/i.test(name))) list.push(['Accept', '*/*']);
    // Part of a file has to come as it is; anything else is smaller compressed.
    const partial = list.some(([name]) => /^range$/i.test(name));
    list.push(['Accept-Encoding', partial ? 'identity' : 'gzip, deflate']);
    const bytes = body == null ? null : new Uint8Array(await new Response(body).arrayBuffer());
    const key = circuitFor(url, list);
    const safe = method === 'GET' || method === 'HEAD';
    let reply;
    let lost = false;
    for (let attempt = 0; !reply; attempt += 1) {
      signal?.throwIfAborted?.();
      try {
        // A second try uses a new connection, and a third a different circuit.
        const other = attempt > 1 || lost;
        reply = await exchange(other ? `${key}~2` : key, method, url, list, bytes, attempt > 0 || !safe);
      } catch (err) {
        // Some exits can't look up every address. One more is asked before giving up.
        if (err.lookup && !lost) lost = true;
        else if (!safe || attempt > 2 || err.refused || err.lookup) throw new Error(`Tor could not load that: ${err.message}`);
      }
    }
    const { headers: out } = reply;
    let stream = reply.body;
    const packed = String(out['content-encoding'] || '').toLowerCase();
    if (packed === 'gzip' || packed === 'deflate') {
      stream = stream.pipeThrough(new DecompressionStream(packed));
      delete out['content-encoding'];
      delete out['content-length'];
    }
    delete out['transfer-encoding'];
    delete out.connection;
    delete out['keep-alive'];
    return { status: reply.status, statusText: reply.statusText, headers: out, body: stream };
  }

  connect(remote, protocols, headers, onopen, onmessage, onclose, onerror) {
    let wire = null;
    let closed = false;
    const finish = (code, reason) => {
      if (closed) return;
      closed = true;
      wire?.close();
      onclose(code, reason);
    };
    (async () => {
      const url = new URL(remote);
      const list = listHeaders(headers).filter(([name]) => !/^sec-websocket-/i.test(name));
      const key = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));
      wire = await Wire.open(circuitFor(url, list), url.hostname.replace(/^\[|\]$/g, ''), Number(url.port) || (url.protocol === 'wss:' ? 443 : 80), url.protocol === 'wss:');
      if (!wire.stream.duplex) throw new Error('That site is too old for live connections through Tor.');
      const lines = [`GET ${url.pathname}${url.search} HTTP/1.1`, `Host: ${url.host}`, ...list.map(([n, v]) => `${n}: ${v}`), 'Upgrade: websocket', 'Connection: Upgrade', `Sec-WebSocket-Key: ${key}`, 'Sec-WebSocket-Version: 13'];
      const wanted = [].concat(protocols || []).filter(Boolean);
      if (wanted.length) lines.push(`Sec-WebSocket-Protocol: ${wanted.join(', ')}`);
      wire.send(new TextEncoder().encode(`${lines.join('\r\n')}\r\n\r\n`));
      const reply = await within(readHead(wire), 30000, 'The site did not answer in time.');
      if (reply.status !== 101) throw new Error(`The site refused a live connection (${reply.status}).`);
      if (closed) return wire.close();
      onopen(String(reply.headers['sec-websocket-protocol'] || ''));
      finish(...await live(wire, onmessage));
    })().catch((err) => {
      if (closed) return;
      onerror(err.message);
      finish(1006, '');
    });
    // Messages are sent in order, even when one has to be unpacked first.
    let sending = Promise.resolve();
    return [
      (data) => {
        sending = sending.then(async () => {
          if (closed) return;
          if (typeof data === 'string') wire?.send(frame(1, new TextEncoder().encode(data)));
          else wire?.send(frame(2, new Uint8Array(data instanceof Blob ? await data.arrayBuffer() : data.buffer || data)));
        });
      },
      (code = 1000, reason = '') => {
        sending = sending.then(() => {
          if (closed) return;
          const note = new TextEncoder().encode(reason);
          wire?.send(frame(8, new Uint8Array([code >> 8, code & 255, ...note])));
          setTimeout(() => finish(code, reason), 1000);
        });
      },
    ];
  }
}
