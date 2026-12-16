// The list of Tor relays for the Tor client that runs in visitors' browsers (public/tor).
//
// The list of all relays comes from webtor-rs's repository, which renews it every day. It names
// only a fingerprint for each relay's keys. The keys for the fastest relays are fetched from
// Tor's directory authorities and checked against those fingerprints, so they can't be swapped.
// (The repository's own selection is the first 450 relays by ID, mostly slow ones.)
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { brotliCompress, brotliDecompress, constants as zlib } from 'node:zlib';

const SOURCE = 'https://raw.githubusercontent.com/privacy-ethereum/webtor-rs/main/webtor/src/cached';
const AUTHORITIES = ['193.23.244.244:80', '131.188.40.189:80', '199.58.81.140:80', '204.13.164.118:80', '171.25.193.9:443'];
const EXITS = 10000; // every suitable one
const TOTAL = 10000;
const AT_ONCE = 8; // requests to the authorities at a time
const BATCH = 90; // what fits in one request
const HOUR = 3600e3;

const pack = promisify(brotliCompress);
const unpack = promisify(brotliDecompress);

async function get(url, ms) {
  const reply = await fetch(url, { signal: AbortSignal.timeout(ms) });
  if (!reply.ok) throw new Error(`status ${reply.status}`);
  return Buffer.from(await reply.arrayBuffer());
}

function fastest(consensus) {
  const relays = consensus.split(/(?=^r )/m).slice(1).map((entry) => ({
    digest: /^m (\S+)/m.exec(entry)?.[1],
    flags: new Set((/^s (.*)/m.exec(entry)?.[1] || '').split(' ')),
    speed: Number(/^w Bandwidth=(\d+)/m.exec(entry)?.[1]) || 0,
  })).filter((r) => r.digest && r.flags.has('Fast') && r.flags.has('Stable')).sort((a, b) => b.speed - a.speed);
  const exits = relays.filter((r) => r.flags.has('Exit') && !r.flags.has('BadExit'));
  const middles = relays.filter((r) => !r.flags.has('Exit') && r.flags.has('V2Dir'));
  const first = exits.slice(0, EXITS);
  return [...first, ...middles.slice(0, TOTAL - first.length)].map((r) => r.digest);
}

// A relay's entry never changes without its fingerprint changing, so each is fetched only once.
let known = new Map();

async function keysFor(digests) {
  const wanted = new Set(digests);
  const found = new Map(digests.filter((d) => known.has(d)).map((d) => [d, known.get(d)]));
  const missing = digests.filter((d) => !found.has(d));
  const batches = [];
  for (let i = 0; i < missing.length; i += BATCH) batches.push(missing.slice(i, i + BATCH));
  let next = 0;
  const worker = async () => {
    for (let n = next++; n < batches.length; n = next++) {
      for (let attempt = 0; attempt < AUTHORITIES.length; attempt += 1) {
        try {
          const host = AUTHORITIES[(n + attempt) % AUTHORITIES.length];
          const text = (await get(`http://${host}/tor/micro/d/${batches[n].join('-')}`, 10000)).toString('latin1');
          for (const entry of text.split(/(?=^onion-key)/m)) {
            const digest = createHash('sha256').update(entry, 'latin1').digest('base64').replace(/=+$/, '');
            if (wanted.has(digest)) found.set(digest, entry);
          }
          break;
        } catch { /* the next authority */ }
      }
    }
  };
  await Promise.all(Array.from({ length: AT_ONCE }, worker));
  known = found;
  return found;
}

const small = (text) => pack(Buffer.from(text, 'latin1'), {
  params: { [zlib.BROTLI_PARAM_QUALITY]: 11, [zlib.BROTLI_PARAM_LGWIN]: 24, [zlib.BROTLI_PARAM_SIZE_HINT]: text.length },
});

// Visitors download the list, so relays without keys (which can't be used) and the lines the
// client doesn't read are left out.
function trim(consensus, found) {
  const end = consensus.indexOf('directory-footer');
  const [head, ...relays] = consensus.slice(0, end).split(/(?=^r )/m);
  const kept = relays.filter((entry) => found.has(/^m (\S+)/m.exec(entry)?.[1]));
  if (end < 0 || kept.length < 1000) throw new Error('the relay list has an unknown format');
  return head + kept.map((entry) => entry.replace(/^(?:v|p|a) .*\n/gm, '')).join('') + consensus.slice(end);
}

async function build() {
  let consensus = await get(`${SOURCE}/consensus.txt.br`, 20000);
  let microdescriptors;
  try {
    const full = (await unpack(consensus)).toString('latin1');
    const digests = fastest(full);
    const found = await keysFor(digests);
    if (found.size < 1000) throw new Error('too few relays answered');
    console.log(`Tor: ${found.size} relays ready`);
    const lists = await Promise.all([small(trim(full, found)), small([...found.values()].join(''))]);
    [consensus, microdescriptors] = lists;
  } catch (err) {
    console.warn('Using the smaller Tor relay selection:', err.message);
    microdescriptors = await get(`${SOURCE}/microdescriptors.txt.br`, 20000);
  }
  return { consensus, microdescriptors, time: Date.now() };
}

let saved = null;
let building = null;
const refresh = () => (building ||= build().then((lists) => (saved = lists)).finally(() => { building = null; }));

// Returns the compressed list, or null. An old one is served while a new one is being made.
export async function torList(name) {
  if (name !== 'consensus' && name !== 'microdescriptors') return null;
  if (!saved) await refresh().catch((err) => console.warn('Could not get the Tor relay list:', err.message));
  else if (Date.now() - saved.time > HOUR) refresh().catch(() => {});
  return saved?.[name] || null;
}

// Fetched ahead, so the first visitor to use Tor doesn't wait for it.
export const warmTorLists = () => refresh().catch(() => {});
