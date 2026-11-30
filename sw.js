/* ============================================================
   sw.js — オフライン対応
   方針:
   - アプリ本体は先にキャッシュして、オフラインでも起動できるようにする
   - 地図タイルは「あとから来たものを貯める」方式。通信できない時は
     キャッシュがあれば出し、無ければ静かに諦める(記録機能は止めない)
   - 更新は次回起動で反映する。記録の途中で画面が入れ替わらないようにする

   パスはすべて「sw.js からの相対」で書く。こうしておくと
   github.io/<リポジトリ名>/ のようなサブディレクトリ配信でも、
   ルート配信でも、同じファイルがそのまま動く。
   ============================================================ */

const CACHE_NAME = 'atlas-app-v4';
const TILE_CACHE = 'atlas-tiles-carto-v3';

/* この Service Worker が置かれている場所。サブパス配信の基準になる */
const BASE = new URL('./', self.location.href);
const abs = (p) => new URL(p, BASE).href;

/* アプリの骨格。ここに挙げたものは初回にまとめて取得する */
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
    // 次の起動を待たずに有効化する(初回だけ)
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

  /* 画面遷移: ネットワーク優先。落ちたらキャッシュ。
     更新した index.html が次回から必ず読まれるようにするため。 */
  if (req.mode === 'navigate') {
    event.respondWith((async () => {
      try {
        const res = await fetch(req);
        if (res && res.ok) {
          const cache = await caches.open(CACHE_NAME);
          cache.put(req, res.clone()).catch(() => {});
        }
        return res;
      } catch (e) {
        const cache = await caches.open(CACHE_NAME);
        return (await cache.match(req)) ||
          (await cache.match(abs('index.html'))) ||
          (await cache.match(abs('./'))) ||
          Response.error();
      }
    })());
    return;
  }

  /* それ以外の自前ファイル:
     CSS と JS は「ネットワーク優先」。更新したのに古い画面が出続けるのを防ぐ。
     取れないときだけキャッシュに落ちるので、オフラインでも動く。
     フォントやアイコンは中身が変わらないので、キャッシュ優先のまま。 */
  const isCode = /\.(css|js)$/i.test(url.pathname);

  event.respondWith((async () => {
    const cache = await caches.open(CACHE_NAME);

    if (isCode) {
      try {
        const res = await fetch(req);
        if (res && res.ok) cache.put(req, res.clone()).catch(() => {});
        return res;
      } catch (e) {
        const hit = await cache.match(req);
        return hit || Response.error();
      }
    }

    const hit = await cache.match(req);
    if (hit) {
      fetch(req).then((res) => { if (res && res.ok) cache.put(req, res.clone()); }).catch(() => {});
      return hit;
    }
    try {
      const res = await fetch(req);
      if (res && res.ok) cache.put(req, res.clone()).catch(() => {});
      return res;
    } catch (e) {
      return Response.error();
    }
  })());
});

/* ページからの合図を受ける */
self.addEventListener('message', (event) => {
  // 新しい版に切り替えてよい、という合図
  if (event.data && event.data.type === 'skip-waiting') {
    self.skipWaiting();
    return;
  }
  if (event.data === 'version' && event.source) {
    event.source.postMessage({ type: 'version', version: CACHE_NAME });
  }
});
