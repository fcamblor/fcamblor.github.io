// Public document link shell (ADR 0006): `doc.html#<endpoint>.<token>`.
// The fragment never reaches this website. This page connects to the author's Tornade over iroh
// with a throwaway key on the doc channel, where only the document and its viewer are served:
//   1. the viewer (Tornade's own file viewer, read-only) is downloaded from the author's instance
//      (`/api/peer/doc-bundle`, SHA-256 checked) into Cache Storage under ./app/doc-<instance>/<build>/,
//      which sw.js serves;
//   2. it is started in this page and fetches `/api/peer/doc/<token>`, routed over iroh below;
//   3. if the viewer can't load, the raw file is shown instead.

import init, { connect_doc } from './pkg/tornade_iroh_web.js';

const $ = (id) => document.getElementById(id);
const LANG = (navigator.language || 'en').toLowerCase().startsWith('fr') ? 'fr' : 'en';
const STRINGS = window.TORNADE_LAUNCHER_I18N ?? {};
const t = (key) => STRINGS[LANG]?.[key] ?? STRINGS.en?.[key] ?? key;
document.documentElement.lang = LANG;

function status(title, body = '', error = false) {
  $('doc-shell').dataset.state = error ? 'error' : 'loading';
  $('doc-title').textContent = title;
  $('doc-body').textContent = body;
}

const CONNECT_MS = 25_000;
const withTimeout = (p, ms) => Promise.race([p, new Promise((_, ko) => setTimeout(() => ko(new Error('timeout')), ms))]);

// --- transport: `/api/…` fetches of this page go to the author's instance ---
async function connect(endpoint) {
  await init({ module_or_path: new URL('./pkg/tornade_iroh_web_bg.wasm', import.meta.url) });
  const link = await withTimeout(connect_doc(endpoint), CONNECT_MS);
  const nativeFetch = window.fetch.bind(window);
  const get = async (path) => {
    const r = await link.fetch('GET', path, [], undefined);
    return new Response([204, 304].includes(r.status) ? null : r.body, { status: r.status, headers: r.headers });
  };
  window.fetch = (input, opts) => {
    const u = new URL(input instanceof Request ? input.url : String(input), location.href);
    const method = (opts?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
    if (u.origin === location.origin && u.pathname.startsWith('/api/') && method === 'GET') return get(u.pathname + u.search);
    return nativeFetch(input, opts);
  };
  return get;
}

// --- viewer bundle: manifest → missing files → gzip → SHA-256 check → Cache Storage ---
const MIME = {
  html: 'text/html', js: 'text/javascript', mjs: 'text/javascript', wasm: 'application/wasm', css: 'text/css',
  svg: 'image/svg+xml', png: 'image/png', webp: 'image/webp', json: 'application/json', woff2: 'font/woff2',
};
const mimeOf = (p) => MIME[p.split('.').pop().toLowerCase()] ?? 'application/octet-stream';
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
const encPath = (p) => p.split('/').map(encodeURIComponent).join('/');

async function download(get, endpoint) {
  const res = await get('/api/peer/doc-bundle');
  if (!res.ok) throw new Error(`doc-bundle: ${res.status}`);
  const bundle = await res.json();
  const key = `doc-${endpoint.slice(0, 16)}`;
  const name = `tornade-app-${key}-${bundle.build_id}`;
  const prefix = new URL(`app/${key}/${bundle.build_id}/`, location.href).href;
  const cache = await caches.open(name);
  const gz = typeof DecompressionStream === 'function';
  await Promise.all(bundle.files.map(async (f) => {
    if (await cache.match(prefix + f.path)) return;
    const r = await get(`/api/peer/doc-gz/${encPath(f.path)}`);
    if (!r.ok) throw new Error(`${f.path}: ${r.status}`);
    if (!gz) throw new Error('DecompressionStream is unavailable');
    const raw = await new Response(r.body.pipeThrough(new DecompressionStream('gzip'))).arrayBuffer();
    const sha = hex(await crypto.subtle.digest('SHA-256', raw));
    if (sha !== f.sha256) throw new Error(`${f.path}: hash mismatch`);
    await cache.put(prefix + f.path, new Response(raw, { headers: { 'content-type': mimeOf(f.path) } }));
  }));
  for (const n of await caches.keys()) if (n.startsWith(`tornade-app-${key}-`) && n !== name) await caches.delete(n);
  return { prefix, cache, entry: bundle.entry };
}

// sw.js serves ./app/ from Cache Storage, once it controls this page.
async function serviceWorker() {
  if (!('serviceWorker' in navigator)) throw new Error('no service worker');
  await navigator.serviceWorker.register('./sw.js', { scope: './' });
  await navigator.serviceWorker.ready;
  if (navigator.serviceWorker.controller) return;
  await withTimeout(new Promise((ok) => navigator.serviceWorker.addEventListener('controllerchange', ok, { once: true })), 5000);
}

// --- start the viewer in this page (same hand-over as launcher.js's `boot`) ---
async function boot({ prefix, cache, entry }, token) {
  const html = await (await cache.match(prefix + entry)).text();
  const doc = new DOMParser().parseFromString(html, 'text/html');
  window.tornadeDoc = { token };
  const base = document.createElement('base');
  base.href = prefix;
  document.head.prepend(base);
  for (const el of [...doc.body.childNodes]) document.body.append(document.importNode(el, true));
  for (const el of [...doc.head.children]) {
    if (el.tagName === 'BASE' || el.tagName === 'TITLE') continue;
    if (el.tagName !== 'SCRIPT') { document.head.append(document.importNode(el, true)); continue; }
    const s = document.createElement('script');
    for (const a of el.attributes) if (a.name !== 'integrity') s.setAttribute(a.name, a.value);
    s.textContent = el.textContent;
    if (el.src && el.type !== 'module') {
      s.async = false;
      await new Promise((ok, ko) => { s.onload = ok; s.onerror = () => ko(new Error(`script ${el.getAttribute('src')}`)); document.head.append(s); });
    } else {
      document.head.append(s);
    }
  }
  $('doc-shell').remove();
  $('doc-shell-style').remove();
}

// --- fallback: the raw file, without the viewer ---
async function raw(get, token) {
  const r = await get(`/api/peer/doc/${token}`);
  if (r.status === 404) return status(t('doc_unavailable_title'), t('doc_unavailable_body'), true);
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const type = r.headers.get('content-type') ?? 'application/octet-stream';
  const blob = await r.blob();
  let el;
  if (type.startsWith('text/html')) {
    el = document.createElement('iframe');
    el.sandbox = 'allow-scripts allow-forms allow-popups allow-modals allow-downloads';
    el.src = URL.createObjectURL(new Blob([blob], { type: 'text/html' }));
  } else if (type.startsWith('image/')) {
    el = document.createElement('img');
    el.src = URL.createObjectURL(blob);
  } else if (type.startsWith('text/') || type === 'application/json') {
    el = document.createElement('pre');
    el.textContent = await blob.text();
  } else {
    el = document.createElement('iframe');
    el.src = URL.createObjectURL(blob);
  }
  el.className = 'doc-raw';
  $('doc-shell').replaceWith(el);
}

async function main() {
  const m = /^#([0-9a-f]{64})\.([0-9a-z]{16,128})$/i.exec(location.hash);
  if (!m) return status(t('doc_bad_link_title'), t('doc_bad_link_body'), true);
  const [, endpoint, token] = m;
  status(t('doc_connecting'));
  let get;
  try {
    get = await connect(endpoint.toLowerCase());
  } catch (e) {
    console.warn('doc: connection failed', e);
    return status(t('doc_offline_title'), t('doc_offline_body'), true);
  }
  try {
    status(t('doc_loading'));
    await serviceWorker();
    await boot(await download(get, endpoint.toLowerCase()), token);
  } catch (e) {
    console.warn('doc: viewer unavailable, showing the raw file', e);
    try {
      await raw(get, token);
    } catch (e2) {
      status(t('doc_offline_title'), e2?.message ?? String(e2), true);
    }
  }
}

main();
