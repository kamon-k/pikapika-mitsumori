// 電波がなくても開けるようにする係と、「共有」された音声を受け取る係。
import { addSharedFile } from './db.js';

const VERSION = 'e3b538b6'; // 中身から自動計算（node tools/stamp.mjs）。手で直さない
const PREFIX = 'recording-test-';
const CACHE = PREFIX + VERSION;
const ASSETS = [
  './', 'style.css', 'app.js', 'tests.js', 'judge.js', 'db.js',
  'manifest.webmanifest', 'icons/icon-192.png', 'icons/icon-512.png',
];

self.addEventListener('install', (e) => {
  e.waitUntil((async () => {
    const c = await caches.open(CACHE);
    await c.addAll(ASSETS.map((u) => new Request(u, { cache: 'reload' })));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    // 同じ場所にある別アプリの物は消さない
    for (const k of await caches.keys()) if (k.startsWith(PREFIX) && k !== CACHE) await caches.delete(k);
    await self.clients.claim();
  })());
});

async function receive(request) {
  let result = 'error';
  try {
    const file = (await request.formData()).getAll('audio').find((f) => f instanceof File && f.size > 0);
    if (file) { await addSharedFile(file, 'share'); result = 'ok'; } else result = 'none';
  } catch (err) { console.error(err); }
  return Response.redirect(new URL(`./?shared=${result}`, self.registration.scope), 303);
}

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (url.origin !== location.origin) return;
  if (e.request.method === 'POST' && url.href === new URL('share', self.registration.scope).href) {
    e.respondWith(receive(e.request));
    return;
  }
  if (e.request.method !== 'GET') return;
  e.respondWith((async () => {
    const c = await caches.open(CACHE);
    const root = e.request.mode === 'navigate' && [new URL('./', self.registration.scope).pathname, new URL('index.html', self.registration.scope).pathname].includes(url.pathname);
    const hit = await c.match(root ? './' : e.request, { ignoreSearch: true });
    return hit ?? fetch(e.request);
  })());
});
