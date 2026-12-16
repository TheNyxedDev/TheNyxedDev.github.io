// The whole page: connects to Tor, then shows sites in one frame.
(async () => {
  const $ = (id) => document.getElementById(id);
  const say = (text) => { $('status').textContent = text; };
  const view = $('view');

  // The key addresses are encrypted with: random, made once, kept in this browser.
  async function codecKey() {
    let key = '';
    try { key = localStorage.getItem('orbit-key') || ''; } catch { /* storage unavailable */ }
    if (!/^[0-9a-f]{64}$/.test(key)) {
      key = [...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, '0')).join('');
      try { localStorage.setItem('orbit-key', key); } catch { /* it will last for this visit */ }
    }
    await (await caches.open('orbit-proxy')).put('/uv/__orbit-key', new Response(key));
    return key;
  }

  const workerActive = (registration) => new Promise((resolve, reject) => {
    const worker = registration.installing || registration.waiting;
    if (!worker) return registration.active ? resolve() : reject(new Error('The worker could not start.'));
    const check = () => {
      if (worker.state === 'activated') resolve();
      else if (worker.state === 'redundant') reject(new Error('The worker could not start.'));
    };
    worker.addEventListener('statechange', check);
    check();
    if (registration.active) setTimeout(resolve, 3000);
  });

  async function start() {
    if (!('serviceWorker' in navigator) || !('SharedWorker' in self)) throw new Error('This browser can’t run the proxy. Try Chrome, Edge or Firefox on a computer.');
    say('Connecting to Tor…');
    self.orbitKey = await codecKey();
    await new Promise((resolve, reject) => {
      const config = document.createElement('script');
      config.src = '/uv/uv.config.js';
      config.onload = resolve;
      config.onerror = () => reject(new Error('A file did not load. Reload the page.'));
      document.head.append(config);
    });
    await (await caches.open('orbit-proxy')).put('/uv/__orbit-tor', new Response('1'));
    const earlier = await navigator.serviceWorker.getRegistration('/uv/');
    earlier?.active?.postMessage('orbit-end');
    const registration = await navigator.serviceWorker.register('/uv/sw.js', { scope: '/uv/', updateViaCache: 'none' });
    await registration.update().catch(() => {});
    await workerActive(registration);
    const workerPath = `/baremux/worker.js?start=${Date.now().toString(36)}`;
    await new self.BareMux.BareMuxConnection(workerPath).setTransport('/tor/transport.mjs', []);
    await new Promise((resolve, reject) => {
      const { port1, port2 } = new MessageChannel();
      const timer = setTimeout(() => reject(new Error('An earlier copy is still running. Close other tabs of this site and reload.')), 4000);
      port1.onmessage = () => { clearTimeout(timer); resolve(); };
      const direct = new SharedWorker(workerPath, 'bare-mux-worker').port;
      registration.active.postMessage('orbit-new-connection', [port2, direct]);
    });
  }

  const encode = (url) => location.origin + self.__uv$config.prefix + self.__uv$config.encodeUrl(url);
  function decode(href) {
    const { prefix, decodeUrl } = self.__uv$config;
    const at = new URL(href);
    const path = at.pathname + at.search + at.hash;
    return path.startsWith(prefix) ? decodeUrl(path.slice(prefix.length)) : '';
  }

  function target(text) {
    const value = text.trim();
    if (/^https?:\/\//i.test(value)) return value;
    if (/^[^\s/]+\.[a-z]{2,}(:\d+)?(\/\S*)?$/i.test(value)) return `https://${value}`;
    return `https://duckduckgo.com/?q=${encodeURIComponent(value)}`;
  }

  let ready = false;
  $('bar').addEventListener('submit', (event) => {
    event.preventDefault();
    const value = $('address').value.trim();
    if (!ready || !value) return;
    $('home').hidden = true;
    view.hidden = false;
    for (const id of ['back', 'forward', 'reload']) $(id).disabled = false;
    view.src = encode(target(value));
    $('address').blur();
  });
  $('back').onclick = () => view.contentWindow.history.back();
  $('forward').onclick = () => view.contentWindow.history.forward();
  $('reload').onclick = () => view.contentWindow.location.reload();

  // There are no tabs, so links that would open one open here.
  function keepHere() {
    try {
      const page = view.contentWindow;
      page.open = (url) => { if (url) page.location.href = url; return page; };
      page.document.addEventListener('click', (event) => {
        const link = event.target.closest?.('a[target]');
        if (link) link.target = '_self';
      }, true);
    } catch { /* not reachable */ }
  }
  view.addEventListener('load', keepHere);
  setInterval(() => {
    if (view.hidden || document.activeElement === $('address')) return;
    try {
      const url = decode(view.contentWindow.location.href);
      if (url) $('address').value = url;
    } catch { /* between pages */ }
  }, 500);

  try {
    await start();
    ready = true;
    $('go').disabled = false;
    say('Ready. Type a search or an address above.');
    $('address').focus();
  } catch (err) {
    say(err.message);
  }
})();
