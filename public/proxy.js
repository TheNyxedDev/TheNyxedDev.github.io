// The whole page: connects to Tor, then shows sites in one frame.
(async () => {
  const $ = (id) => document.getElementById(id);
  // Only "Connected" or a problem is shown; while connecting there is just the line along the top.
  const say = (text, state = 'busy') => {
    $('status').textContent = text;
    $('state').dataset.state = state;
    $('retry').hidden = state !== 'error';
    $('connecting').hidden = state !== 'busy';
    if (state !== 'busy') $('query').placeholder = state === 'ready' ? 'Search DuckDuckGo or type a URL' : 'Not connected';
  };
  const view = $('view');

  if (window === window.top) {
    $('gate').hidden = false;
    $('connecting').hidden = true;
    $('home').hidden = true;
    $('start').onclick = () => {
      const win = window.open('about:blank', '_blank');
      if (!win) { $('gateNote').textContent = 'Allow pop-ups, then press Start again.'; return; }
      win.opener = null;
      const doc = win.document;
      doc.title = 'New tab';
      doc.body.style.cssText = 'margin:0;background:#1f1f1f;overflow:hidden';
      const frame = doc.createElement('iframe');
      frame.title = 'Page';
      frame.referrerPolicy = 'no-referrer';
      frame.allow = 'fullscreen; autoplay; clipboard-read; clipboard-write';
      frame.allowFullscreen = true;
      frame.style.cssText = 'position:fixed;inset:0;width:100%;height:100%;border:0';
      frame.src = location.origin + '/';
      doc.body.append(frame);
    };
    return;
  }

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
    say('Connecting…');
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
  // The bar at the top of a page while it loads. Restarting the animation needs a reflow.
  function loading(on) {
    const bar = $('load');
    bar.classList.remove('on');
    if (!on) return;
    void bar.offsetWidth;
    bar.classList.add('on');
  }
  function show(browsing) {
    $('home').hidden = browsing;
    $('top').hidden = !browsing;
    view.hidden = !browsing;
  }
  function open(text) {
    const value = text.trim();
    if (!ready || !value) return;
    show(true);
    loading(true);
    $('address').value = target(value);
    view.src = encode(target(value));
    document.activeElement?.blur();
  }
  for (const [form, input] of [['bar', 'address'], ['homeForm', 'query']]) {
    $(form).addEventListener('submit', (event) => {
      event.preventDefault();
      open($(input).value);
    });
  }
  const apps = $('apps');
  const showApps = (on) => { apps.hidden = !on; $('appsBtn').setAttribute('aria-expanded', String(on)); };
  $('appsBtn').onclick = (event) => { event.stopPropagation(); showApps(apps.hidden); };
  document.addEventListener('click', (event) => { if (!apps.contains(event.target)) showApps(false); });
  document.addEventListener('keydown', (event) => { if (event.key === 'Escape') showApps(false); });
  for (const link of document.querySelectorAll('[data-url]')) link.onclick = () => { showApps(false); open(link.dataset.url); };
  $('paste').onclick = async () => {
    try {
      const text = (await navigator.clipboard.readText()).trim();
      if (!text) return toast('The clipboard is empty.');
      $('query').value = text;
      $('clear').hidden = false;
      open(text);
    } catch { toast('This browser did not allow reading the clipboard.'); }
  };

  let toastTimer;
  function toast(text) {
    const box = $('toast');
    box.textContent = text;
    box.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { box.hidden = true; }, 3500);
  }

  // A different circuit, and so a different exit, for the site in view. The Tor transport listens on this channel.
  const routes = 'BroadcastChannel' in self ? new BroadcastChannel('orbit-tor') : null;
  $('newRoute').onclick = () => {
    let host = '';
    try { host = new URL(decode(view.contentWindow.location.href)).hostname; } catch { /* between pages */ }
    if (!host) try { host = new URL($('address').value).hostname; } catch { /* not an address */ }
    if (!host || !routes) return toast('Open a site first.');
    routes.postMessage({ type: 'new-route', host });
    toast(`Trying a different route for ${host.replace(/^www\./, '')}…`);
    loading(true);
    try { view.contentWindow.location.reload(); } catch { view.src = encode($('address').value); }
  };
  $('homeBtn').onclick = () => {
    show(false);
    loading(false);
    view.src = 'about:blank';
    $('query').value = '';
    $('clear').hidden = true;
    $('query').focus();
  };
  $('back').onclick = () => view.contentWindow.history.back();
  $('forward').onclick = () => view.contentWindow.history.forward();
  $('reload').onclick = () => { loading(true); view.contentWindow.location.reload(); };
  const fullScreen = () => (document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen?.());
  $('full').onclick = fullScreen;
  $('fullHome').onclick = fullScreen;
  $('retry').onclick = () => location.reload();
  const query = $('query');
  $('clear').onclick = () => { query.value = ''; $('clear').hidden = true; query.focus(); suggest(); };

  // Dialogs close with their buttons or a click outside.
  const how = $('howDialog');
  for (const button of document.querySelectorAll('.how')) button.onclick = () => how.showModal();
  for (const dialog of document.querySelectorAll('dialog')) {
    for (const button of dialog.querySelectorAll('[data-close]')) button.onclick = () => dialog.close();
    dialog.addEventListener('click', (event) => {
      const box = dialog.getBoundingClientRect();
      const outside = event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom;
      if (event.target === dialog && outside) dialog.close();
    });
  }

  // Kept in this browser only.
  const load = (name) => { try { return JSON.parse(localStorage.getItem(name)) || []; } catch { return []; } };
  const save = (name, value) => { try { localStorage.setItem(name, JSON.stringify(value)); } catch { /* storage unavailable */ } };
  const svg = (path) => `<svg viewBox="0 0 24 24">${path}</svg>`;
  const escape = (text) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

  /* Recent searches, shown under the box as suggestions. */
  const list = $('suggest');
  let picked = -1;
  function remember(text) {
    const value = text.trim();
    if (!value) return;
    save('orbit-recent', [value, ...load('orbit-recent').filter((item) => item !== value)].slice(0, 30));
  }
  function suggest() {
    const typed = query.value.trim().toLowerCase();
    const items = load('orbit-recent').filter((item) => item.toLowerCase().includes(typed) && item.toLowerCase() !== typed).slice(0, 8);
    picked = -1;
    const visible = document.activeElement === query && items.length > 0;
    list.hidden = !visible;
    $('search').classList.toggle('open', visible);
    if (!visible) return;
    list.innerHTML = items.map((item, i) => {
      const at = typed ? item.toLowerCase().indexOf(typed) : -1;
      const label = at < 0 ? escape(item) : `${escape(item.slice(0, at))}<b>${escape(item.slice(at, at + typed.length))}</b>${escape(item.slice(at + typed.length))}`;
      return `<li role="option" data-i="${i}">${svg('<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>')}<span>${label}</span><button class="icon" type="button" aria-label="Remove" data-remove="${i}">${svg('<path d="M18 6 6 18M6 6l12 12"/>')}</button></li>`;
    }).join('') + `<li class="foot"><button type="button" data-clear-all>Clear recent searches</button></li>`;
    list.items = items;
  }
  function highlight(step) {
    const rows = [...list.querySelectorAll('li[data-i]')];
    if (!rows.length) return;
    if (picked < 0) list.typed = query.value;
    const slots = rows.length + 1; // the rows, and "back to what was typed"
    picked = ((picked + 1 + step) % slots + slots) % slots - 1;
    rows.forEach((row, i) => row.classList.toggle('on', i === picked));
    query.value = picked >= 0 ? list.items[picked] : list.typed;
  }
  query.addEventListener('input', () => { $('clear').hidden = !query.value; suggest(); });
  query.addEventListener('focus', suggest);
  query.addEventListener('blur', () => setTimeout(() => { if (document.activeElement !== query) { list.hidden = true; $('search').classList.remove('open'); } }, 150));
  query.addEventListener('keydown', (event) => {
    if (list.hidden) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); highlight(event.key === 'ArrowDown' ? 1 : -1); }
    if (event.key === 'Escape') { list.hidden = true; $('search').classList.remove('open'); }
  });
  list.addEventListener('mousedown', (event) => event.preventDefault()); // keeps the box focused
  list.addEventListener('click', (event) => {
    if (event.target.closest('[data-clear-all]')) { save('orbit-recent', []); suggest(); return; }
    const remove = event.target.closest('[data-remove]');
    if (remove) {
      const gone = list.items[Number(remove.dataset.remove)];
      save('orbit-recent', load('orbit-recent').filter((item) => item !== gone));
      suggest();
      return;
    }
    const row = event.target.closest('li[data-i]');
    if (!row) return;
    query.value = list.items[Number(row.dataset.i)];
    remember(query.value);
    open(query.value);
  });
  $('homeForm').addEventListener('submit', () => remember(query.value));
  // "/" jumps to the search box, as on most search sites.
  document.addEventListener('keydown', (event) => {
    if (event.key !== '/' || !$('top').hidden || /^(INPUT|TEXTAREA)$/.test(document.activeElement?.tagName)) return;
    event.preventDefault();
    query.focus();
  });

  /* Shortcuts the visitor adds, after the built-in ones. */
  const colours = ['#8f74ff', '#4cd7f6', '#c6ff3d', '#ff6fa8', '#ffc53d', '#8ab4f8'];
  function drawShortcuts() {
    for (const old of document.querySelectorAll('.tile.mine')) old.remove();
    const add = $('addTile');
    load('orbit-shortcuts').forEach(({ name, url }, i) => {
      const tile = document.createElement('button');
      tile.className = 'tile mine';
      tile.type = 'button';
      tile.disabled = !ready;
      tile.dataset.go = url;
      tile.title = url;
      tile.innerHTML = `<i><em class="letter" style="background:${colours[i % colours.length]}">${escape(name.trim()[0]?.toUpperCase() || '?')}</em></i><span>${escape(name)}</span><span class="remove" role="button" tabindex="0" aria-label="Remove ${escape(name)}" data-drop="${i}">${svg('<path d="M18 6 6 18M6 6l12 12"/>')}</span>`;
      add.before(tile);
    });
    add.hidden = load('orbit-shortcuts').length >= 7;
  }
  document.querySelector('.tiles').addEventListener('click', (event) => {
    const drop = event.target.closest('[data-drop]');
    if (drop) {
      event.stopPropagation();
      save('orbit-shortcuts', load('orbit-shortcuts').filter((_, i) => i !== Number(drop.dataset.drop)));
      drawShortcuts();
      return;
    }
    const tile = event.target.closest('.tile.mine');
    if (tile && !tile.disabled) open(tile.dataset.go);
  });
  $('addTile').onclick = () => { $('addForm').reset(); $('addDialog').showModal(); $('addName').focus(); };
  $('addForm').addEventListener('submit', () => {
    const name = $('addName').value.trim();
    const url = target($('addUrl').value);
    if (!name || !/^https?:\/\//.test(url)) return;
    save('orbit-shortcuts', [...load('orbit-shortcuts'), { name, url }].slice(0, 7));
    drawShortcuts();
  });
  drawShortcuts();

  // There are no tabs, so links that would open one open here.
  function keepHere() {
    loading(false);
    try {
      const page = view.contentWindow;
      page.open = (url) => { if (url) page.location.href = url; return page; };
      page.addEventListener('beforeunload', () => loading(true));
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

  $('query').focus();
  try {
    await start();
    ready = true;
    for (const button of document.querySelectorAll('#go, #homeGo, #searchGo, [data-url], .tile.mine')) button.disabled = false;
    say('Connected', 'ready');
  } catch (err) {
    say(err.message.replace(/\bTor\b/g, 'the network'), 'error');
  }
})();
