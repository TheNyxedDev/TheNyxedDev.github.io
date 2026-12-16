// Settings for the service worker layer. Addresses are encrypted with codec.js, using the key
// in self.orbitKey: the page sets it before loading this file, and the worker (sw.js) adds it
// to the copy of this file that proxied pages load.
(() => {
  let codec;
  const cipher = () => codec || (codec = self.orbitCodec(self.orbitKey));
  self.__uv$config = {
    prefix: '/uv/service/',
    encodeUrl: (url) => cipher().encode(url),
    decodeUrl: (path) => {
      // A form or an anchor adds ?query or #fragment after the encrypted part: carry it over.
      const [, body, rest] = String(path).match(/^([^?#]*)(.*)$/s);
      const url = cipher().decode(body);
      if (!url || !rest) return url;
      return url.split(rest.startsWith('?') ? /[?#]/ : '#')[0] + rest;
    },
    handler: '/uv/uv.handler.js',
    client: '/uv/uv.client.js',
    bundle: '/uv/uv.bundle.js',
    config: '/uv/uv.config.js',
    sw: '/uv/uv.sw.js',
  };
})();
