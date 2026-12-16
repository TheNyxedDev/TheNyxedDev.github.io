// AES-256 codec for proxied addresses.
//
// The service worker turns the address of every proxied page and file into a path under
// /uv/service/. With this codec that path is AES-256 ciphertext, so the address can't be read
// from the URL, the browser history, or by a filter watching requests. The key is random per
// browser and kept in that browser. The cipher has to be synchronous, which rules out the
// browser's built-in (async) WebCrypto.
(() => {
  'use strict';

  // AES-256 in a synthetic-IV construction: the IV is a CBC-MAC of the address, and the address
  // is then encrypted in CTR mode from that IV. Encoding is deterministic (the same address
  // always gives the same path, which keeps the browser cache working) and decoding verifies
  // the MAC, so a path that wasn't produced with this key is rejected.
  function aesCore(hex) {
    const S = new Uint8Array(256);
    let p = 1, q = 1;
    do {
      p = (p ^ (p << 1) ^ (p & 0x80 ? 0x11b : 0)) & 255;
      q ^= q << 1; q ^= q << 2; q ^= q << 4; q &= 255;
      if (q & 0x80) q ^= 0x09;
      S[p] = (q ^ ((q << 1 | q >> 7) & 255) ^ ((q << 2 | q >> 6) & 255) ^ ((q << 3 | q >> 5) & 255) ^ ((q << 4 | q >> 4) & 255)) ^ 0x63;
    } while (p !== 1);
    S[0] = 0x63;
    const xt = (b) => ((b << 1) ^ (b & 0x80 ? 0x1b : 0)) & 255;

    // 32-byte key -> 15 round keys
    const expand = (key) => {
      const w = new Uint8Array(240);
      w.set(key);
      let rc = 1;
      for (let i = 32; i < 240; i += 4) {
        let a = w[i - 4], b = w[i - 3], c = w[i - 2], d = w[i - 1];
        if (i % 32 === 0) { const r = a; a = S[b] ^ rc; b = S[c]; c = S[d]; d = S[r]; rc = xt(rc); }
        else if (i % 32 === 16) { a = S[a]; b = S[b]; c = S[c]; d = S[d]; }
        w[i] = w[i - 32] ^ a; w[i + 1] = w[i - 31] ^ b; w[i + 2] = w[i - 30] ^ c; w[i + 3] = w[i - 29] ^ d;
      }
      return w;
    };
    const s = new Uint8Array(16), t = new Uint8Array(16);
    // Encrypts one 16-byte block of `input` into `out`.
    const block = (w, input, out) => {
      for (let i = 0; i < 16; i++) s[i] = input[i] ^ w[i];
      for (let round = 1; round <= 14; round++) {
        for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) t[c * 4 + r] = S[s[((c + r) & 3) * 4 + r]];
        if (round < 14) {
          for (let c = 0; c < 16; c += 4) {
            const a = t[c], b = t[c + 1], d = t[c + 2], e = t[c + 3], x = a ^ b ^ d ^ e;
            s[c] = a ^ x ^ xt(a ^ b); s[c + 1] = b ^ x ^ xt(b ^ d); s[c + 2] = d ^ x ^ xt(d ^ e); s[c + 3] = e ^ x ^ xt(e ^ a);
          }
        } else s.set(t);
        for (let i = 0; i < 16; i++) s[i] ^= w[round * 16 + i];
      }
      out.set(s);
    };

    const key = new Uint8Array(32);
    for (let i = 0; i < 32; i++) key[i] = parseInt(hex.substr(i * 2, 2), 16);
    const cipherKey = expand(key);
    // A separate MAC key, derived from the main one.
    const derived = new Uint8Array(32), half = new Uint8Array(16);
    block(cipherKey, new Uint8Array(16).fill(1), half); derived.set(half, 0);
    block(cipherKey, new Uint8Array(16).fill(2), half); derived.set(half, 16);
    const macKey = expand(derived);

    const mac = (data) => {
      const x = new Uint8Array(16);
      x[0] = data.length >>> 24; x[1] = data.length >>> 16; x[2] = data.length >>> 8; x[3] = data.length;
      block(macKey, x, x);
      for (let i = 0; i < data.length; i += 16) {
        for (let j = 0; j < 16 && i + j < data.length; j++) x[j] ^= data[i + j];
        block(macKey, x, x);
      }
      return x;
    };
    const ctr = (iv, data, out, at) => {
      const counter = iv.slice(), stream = new Uint8Array(16);
      for (let i = 0; i < data.length; i += 16) {
        block(cipherKey, counter, stream);
        for (let j = 0; j < 16 && i + j < data.length; j++) out[at + i + j] = data[i + j] ^ stream[j];
        for (let k = 15; k >= 0 && ++counter[k] === 0; k--);
      }
    };
    const textIn = new TextEncoder(), textOut = new TextDecoder();
    return {
      enc(text) {
        const plain = textIn.encode(text);
        const out = new Uint8Array(16 + plain.length);
        out.set(mac(plain));
        ctr(out.subarray(0, 16), plain, out, 16);
        let bin = '';
        for (let i = 0; i < out.length; i++) bin += String.fromCharCode(out[i]);
        return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
      },
      dec(text) {
        try {
          const bin = atob(text.replace(/-/g, '+').replace(/_/g, '/'));
          if (bin.length < 17) throw 0;
          const raw = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) raw[i] = bin.charCodeAt(i);
          const plain = new Uint8Array(raw.length - 16);
          ctr(raw.subarray(0, 16), raw.subarray(16), plain, 0);
          const check = mac(plain);
          for (let i = 0; i < 16; i++) if (check[i] !== raw[i]) throw 0;
          return textOut.decode(plain);
        } catch {
          // Not something this key produced.
          return '';
        }
      },
    };
  }

  // self.orbitCodec(key) returns { encode, decode } for a 256-bit key given in hex.
  self.orbitCodec = (keyHex) => {
    if (!/^[0-9a-f]{64}$/.test(keyHex)) throw new Error('The codec needs a 256-bit key in hex');
    const cipher = aesCore(keyHex);
    return {
      encode: (url) => (url ? cipher.enc(url) : url),
      decode: (path) => (path ? cipher.dec(path) : path),
    };
  };
})();
