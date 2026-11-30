/* ============================================================
   sw.js — オフライン対応
   方針:
   - アプリ本体（HTML/CSS/JS）はネットワーク優先。更新が必ず届く。
     通信できないときだけキャッシュから出す（オフラインでも起動する）
   - 地図タイルは「あとから来たものを貯める」方式
   - フォント・アイコンは中身が変わらないのでキャッシュ優先

   なぜネットワーク優先なのか:
   キャッシュ優先にすると、更新しても古い画面が出続ける。
   Service Worker は古い版が動き続けるあいだ新しい版に切り替わらない
   ことがあるため、「新しい版を見つけたら自動で読み直す」だけでは
   取りこぼす。取得のたびに取りに行く方が確実で、オフラインも保てる。

   パスはすべて「sw.js からの相対」で書く。github.io/<リポジトリ名>/
   のようなサブディレクトリ配信でも、ルート配信でも同じものが動く。
   ============================================================ */

const CACHE_NAME = 'atlas-app-v5';
const TILE_CACHE = 'atlas-tiles-carto-v4';

/* この Service Worker が置かれている場所。サブパス配信の基準になる */
const BASE = new URL('./', self.location.href);
const abs = (p) => new URL(p, BASE).href;

/* オフライン時に使う控え。初回にまとめて取得する */
const SHELL = [
  './',
  'index.html',
  'manifest.webmanifest',
  'css/tokens.css',
  'css/components.css',
  'css/style.css',
  'js/settings.js',
  'js/store.js',
  'js/geo-data.js',
  'js/labels-ja.js',
  'js/app.js',
  'vendor/leaflet.css',
  'vendor/leaflet.js',
  'vendor/fonts/fonts.css',
  'vendor/fonts/ibm-plex-mono-400.woff2',
  'vendor/fonts/ibm-plex-mono-500.woff2',
  'vendor/fonts/newsreader-400.woff2',
  'vendor/fonts/newsreader-500.woff2',
  'vendor/fonts/newsreader-400-italic.woff2',
  'assets/icons/icon-192x192.png',
  'assets/icons/icon-512x512.png',
  'assets/icons/icon-maskable-192x192.png',
  'assets/icons/icon-maskable-512x512.png'
].map(abs);

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    // 1枚失敗してもインストール全体を止めない
    await Promise.all(SHELL.map((url) => cache.add(url).catch(() => {})));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keep = new Set([CACHE_NAME, TILE_CACHE]);
    const names = await caches.keys();
    await Promise.all(names.filter((n) => !keep.has(n)).map((n) => caches.delete(n)));
    await self.clients.claim();
  })());
});

/* キャッシュから出しつつ、裏で新しいものを取りに行く */
async function staleWhileRevalidate(req, cache) {
  const hit = await cache.match(req);
  const net = fetch(req).then((res) => {
    if (res && res.ok) cache.put(req, res.clone()).catch(() => {});
    return res;
  }).catch(() => null);
  if (hit) { net.catch(() => {}); return hit; }
  const res = await net;
  return res || Response.error();
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);

  /* 地図タイル: キャッシュ優先。無ければ取りに行き、取れたら貯める。
     取れなくても例外にしない(地図が出ないだけで記録は使える) */
  if (url.hostname.endsWith('basemaps.cartocdn.com')) {
    event.respondWith((async () => {
      const cache = await caches.open(TILE_CACHE);
      const hit = await cache.match(req);
      if (hit) return hit;
      try {
        const res = await fetch(req);
        if (res && res.ok) cache.put(req, res.clone()).catch(() => {});
        return res;
      } catch (e) {
        // 通信できないしキャッシュも無い: 透明な1pxを返して地図を壊さない
        return new Response(
          Uint8Array.from(atob('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'), (c) => c.charCodeAt(0)),
          { status: 200, headers: { 'Content-Type': 'image/gif' } }
        );
      }
    })());
    return;
  }

  // 別オリジンはそのまま
  if (url.origin !== self.location.origin) return;

  /* アプリ本体: ネットワーク優先。
     更新した内容が必ず届き、通信できないときだけキャッシュに落ちる。 */
  const isAppFile = req.mode === 'navigate' ||
    /\.(html|css|js|webmanifest)$/i.test(url.pathname) ||
    url.pathname === BASE.pathname;

  if (isAppFile) {
    event.respondWith((async () => {
      const cache = await caches.open(CACHE_NAME);
      try {
        const res = await fetch(req, { cache: 'no-cache' });
        if (res && res.ok) cache.put(req, res.clone()).catch(() => {});
        return res;
      } catch (e) {
        return (await cache.match(req)) ||
          (await cache.match(abs('index.html'))) ||
          (await cache.match(abs('./'))) ||
          Response.error();
      }
    })());
    return;
  }

  /* フォント・アイコン: キャッシュ優先（中身が変わらないため） */
  event.respondWith((async () => {
    const cache = await caches.open(CACHE_NAME);
    return staleWhileRevalidate(req, cache);
  })());
});

/* ページからの合図を受ける */
self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'skip-waiting') {
    self.skipWaiting();
    return;
  }
  if (event.data === 'version' && event.source) {
    event.source.postMessage({ type: 'version', version: CACHE_NAME });
  }
});
