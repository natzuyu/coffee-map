/* ============================================================
   app.js — コーヒーマップ
   画面の組み立てと操作。データの保存は store.js。
   ============================================================ */
(function () {
  'use strict';

  const G = window.COFFEE_GEO;
  const $ = (s, r) => (r || document).querySelector(s);
  const $$ = (s, r) => Array.from((r || document).querySelectorAll(s));
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (m) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m]));
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  const uid = () => 'e' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  const pad = (n) => String(n).padStart(2, '0');
  const today = () => { const d = new Date(); return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); };
  const fmtDate = (iso) => (iso || '').replace(/-/g, '.');
  const num = (v) => { const n = parseFloat(v); return isFinite(n) ? n : null; };

  /* ---------------- 状態 ---------------- */
  let state = Store.loadLocal() || Store.emptyState();
  const defaults = { mapStyle: 'relief', photoMax: 1200, photoQuality: 0.78, lastSaveName: '' };
  Object.keys(defaults).forEach((k) => { if (state.settings[k] == null) state.settings[k] = defaults[k]; });
  // 旧バージョンの地図スタイル名を引き継がない
  if (!['relief', 'terrain', 'photo'].includes(state.settings.mapStyle)) state.settings.mapStyle = 'relief';

  const view = { tab: 'entries', groupBy: 'origin', rankBy: 'rating', search: '', sort: 'recent', process: '', roast: '', selectedId: null };
  let map, pointsLayer, tileLayer, refLayer = null, ghostLayer = null, fileHandle = null, persistTimer = null, quotaWarned = false;

  /* ---------------- 標高 → 色（紙の上で読める濃さに調整済み） ---------------- */
  const ELEV_STOPS = [
    [300,  [43, 96, 118]],
    [800,  [61, 110, 99]],
    [1100, [90, 122, 85]],
    [1400, [126, 132, 70]],
    [1650, [160, 136, 67]],
    [1900, [176, 106, 58]],
    [2300, [138, 58, 40]]
  ];
  function elevColor(m) {
    const e = clamp(m || 300, 300, 2300);
    let a = ELEV_STOPS[0], b = ELEV_STOPS[ELEV_STOPS.length - 1];
    for (let i = 0; i < ELEV_STOPS.length - 1; i++) {
      if (e >= ELEV_STOPS[i][0] && e <= ELEV_STOPS[i + 1][0]) { a = ELEV_STOPS[i]; b = ELEV_STOPS[i + 1]; break; }
    }
    const t = (e - a[0]) / Math.max(1, b[0] - a[0]);
    const c = a[1].map((v, i) => Math.round(v + (b[1][i] - v) * t));
    return 'rgb(' + c.join(',') + ')';
  }
  const elevPercent = (m) => clamp(((m || 600) - 600) / (2300 - 600) * 100, 0, 100);

  /* ---------------- マスタ参照 ---------------- */
  const allOrigins = () => G.origins.concat(state.customOrigins || []);
  const originById = (id) => allOrigins().find((o) => o.id === id) || null;
  const processById = (id) => G.processes.find((p) => p.id === id) || null;
  const roastById = (id) => G.roasts.find((r) => r.id === id) || null;
  const pName = (id) => (processById(id) || {}).name || '—';
  const rName = (id) => (roastById(id) || {}).name || '—';
  const ratingWord = (r) => G.ratingWords[clamp(Math.round(r || 1) - 1, 0, 9)];

  /* ---------------- 通知 ---------------- */
  function toast(msg, bad) {
    const t = document.createElement('div');
    t.className = 'toast' + (bad ? ' toast--bad' : ' toast--ok');
    t.textContent = msg;
    $('#toasts').appendChild(t);
    setTimeout(() => { t.style.opacity = '0'; setTimeout(() => t.remove(), 220); }, 2600);
  }

  /* ---------------- 読み込み中の見せ方 ----------------
     重い処理の前に骨組みを出し、終わったら消す。
     画面が固まったように見せないための最低限の仕掛け。 */

  function showListSkeleton(rows) {
    const box = document.querySelector('#entryList');
    if (!box) return;
    const n = rows == null ? 4 : rows;
    let html = '';
    for (let i = 0; i < n; i++) {
      html += '<div class="sk-row" aria-hidden="true">' +
        '<div class="skeleton sk-date"></div>' +
        '<div class="sk-body">' +
          '<div class="skeleton skeleton-line" style="width:' + (58 + (i * 11) % 34) + '%"></div>' +
          '<div class="skeleton skeleton-line" style="width:' + (40 + (i * 7) % 30) + '%"></div>' +
        '</div>' +
      '</div>';
    }
    box.innerHTML = html;
    box.setAttribute('aria-busy', 'true');
    document.querySelector('#entryList')?.closest('.page-scroll')?.setAttribute('aria-busy', 'true');
  }

  function clearListSkeleton() {
    const box = document.querySelector('#entryList');
    if (!box) return;
    box.removeAttribute('aria-busy');
    box.closest('.page-scroll')?.removeAttribute('aria-busy');
    if (box.querySelector('.sk-row')) render();
  }

  /* 画面上部に細い進捗線を出す（取り消し不能な待ち時間だけ） */
  let progressTimer = null;
  function showProgress() {
    let bar = document.querySelector('.progress-bar');
    if (!bar) {
      bar = document.createElement('div');
      bar.className = 'progress-bar';
      bar.setAttribute('role', 'progressbar');
      bar.setAttribute('aria-label', '処理中');
      bar.innerHTML = '<span></span>';
      document.body.appendChild(bar);
    }
    bar.classList.add('is-on');
    clearTimeout(progressTimer);
    progressTimer = setTimeout(hideProgress, 4000);
  }
  function hideProgress() {
    clearTimeout(progressTimer);
    const bar = document.querySelector('.progress-bar');
    if (bar) bar.classList.remove('is-on');
  }

  /* ---------------- 保存 ---------------- */
  function setSaveNote(kind) {
    const el = $('#saveState');
    if (!el) return;
    el.className = 'save-note' + (kind === 'saving' ? ' is-saving' : kind === 'error' ? ' is-error' : '');
    const label = kind === 'saving' ? '保存中' : kind === 'error' ? '保存できません' : fileHandle ? 'ファイルに保存' : '端末内に保存';
    el.querySelector('.label').textContent = label;
    el.title = fileHandle ? '保存先: ' + fileHandle.name : 'このブラウザの中に保存しています。設定からファイル保存も選べます';
  }

  function persist(opts) {
    opts = opts || {};
    setSaveNote('saving');
    try {
      Store.saveLocal(state);
    } catch (e) {
      if (!quotaWarned) { quotaWarned = true; toast('端末内の控えを保存できませんでした', true); }
    }
    // 写真の多い記録は時間がかかるので、上部に細い進捗を出す
    if (opts.progress) showProgress();
    Store.saveFull(state).then((ok) => {
      hideProgress();
      if (!ok) {
        setSaveNote('error');
        if (!quotaWarned) { quotaWarned = true; toast('保存容量が不足しています。設定で保存先ファイルを選んでください', true); }
      } else if (!fileHandle) {
        setSaveNote('ok');
      }
    }).catch(() => { hideProgress(); setSaveNote('error'); });
    if (fileHandle) {
      clearTimeout(persistTimer);
      persistTimer = setTimeout(async () => {
        try { await Store.writeHandle(fileHandle, state); setSaveNote('ok'); }
        catch (e) { setSaveNote('error'); }
      }, 500);
    } else {
      setTimeout(() => { if ($('#saveState').className.indexOf('error') < 0) setSaveNote('ok'); }, 300);
    }
    if (opts.render !== false) render();
  }

  /* ---------------- 絞り込み ---------------- */
  /* ひらがなをカタカナに寄せる（「けにあ」で「ケニア」を引けるように） */
  function kana(s) {
    return String(s || '').replace(/[\u3041-\u3096]/g, (c) =>
      String.fromCharCode(c.charCodeAt(0) + 0x60));
  }

  function matches(e, q) {
    if (!q) return true;
    const org = originById(e.originId) || {};
    const hay = [
      e.originName, e.country, e.region, e.farm, e.roaster, e.note, e.varietal,
      pName(e.process), rName(e.roast), String(e.elevation), String(e.rating),
      org.alias || '', org.name || '', org.country || '', org.region || '', org.flavor || ''
    ].join(' ').toLowerCase();
    const hayKana = kana(hay);
    return q.toLowerCase().split(/\s+/).filter(Boolean).every((w) =>
      hay.indexOf(w) >= 0 || hayKana.indexOf(kana(w)) >= 0);
  }

  function visibleEntries() {
    let list = state.entries.filter((e) => matches(e, view.search.trim()));
    if (view.process) list = list.filter((e) => e.process === view.process);
    if (view.roast) list = list.filter((e) => e.roast === view.roast);
    const s = view.sort;
    list.sort((a, b) => {
      if (s === 'rating') return (b.rating || 0) - (a.rating || 0);
      if (s === 'elevation') return (b.elevation || 0) - (a.elevation || 0);
      if (s === 'origin') return String(a.country + a.originName).localeCompare(String(b.country + b.originName), 'ja');
      if (s === 'roaster') return String(a.roaster || '~').localeCompare(String(b.roaster || '~'), 'ja');
      return String(b.drankOn || b.createdAt || '').localeCompare(String(a.drankOn || a.createdAt || ''));
    });
    return list;
  }

  /* ============================================================
     地図
     タイルは CARTO のベースマップを使う。
     このアプリは日本語の地名を自前で重ねるので、地名が焼き込まれていない
     スタイル（*_nolabels）を使う。地名入りのタイルだと文字が二重になる。

     APIキーは無料（クレジットカード不要）で取得できる。
       https://carto.com/basemaps/apikey/
     非商用なら月500万リクエストまで無料。
     キーは settings.js に書く（無くても地図以外は動く）。
     ============================================================ */
  const CARTO_KEY = (window.CA_SETTINGS && window.CA_SETTINGS.cartoKey) || 'cb1_5i9s_1_cb026eb45a21fba3fe76eee4';
  const CARTO_SUB = 'abcd';

  function cartoUrl(style) {
    const base = 'https://{s}.basemaps.cartocdn.com/' + style + '/{z}/{x}/{y}{r}.png';
    return CARTO_KEY ? base + '?key=' + encodeURIComponent(CARTO_KEY) : base;
  }

  const CARTO_ATTR = '地図 &copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> ' +
    '&copy; <a href="https://carto.com/attributions">CARTO</a>';

  /* ============================================================
     地図の下地
     3種類は実際に見た目が違うものだけを並べる。
     - 淡色 … 陸は生成り、海は淡い水色。紙の台帳に一番馴染む
     - 灰色 … 海が灰色で陸が白。色が最も少なく、点の色が引き立つ
     - 濃色 … 黒地に白。暗い画面で使う。写真の記録と相性がよい
     ============================================================ */
  const TILES = {
    relief: { url: cartoUrl('rastertiles/voyager_nolabels'), label: '淡色', attr: CARTO_ATTR, sub: CARTO_SUB },
    terrain: { url: cartoUrl('rastertiles/light_nolabels'), label: '灰色', attr: CARTO_ATTR, sub: CARTO_SUB },
    photo: { url: cartoUrl('rastertiles/dark_nolabels'), label: '濃色', attr: CARTO_ATTR, sub: CARTO_SUB }
  };

  function pageWidth() {
    const p = $('#page');
    if (!p) return 0;
    // スマホ・タブレット縦では一覧が地図の上に重なるので、地図の余白は要らない
    if (matchMedia('(max-width:900px)').matches) return 0;
    return Math.round(p.getBoundingClientRect().width);
  }

  function initMap() {
    map = L.map('map', {
      zoomControl: false,
      worldCopyJump: true,
      minZoom: 2,
      maxZoom: 13,
      // 拡大率は整数刻みにする。連続値だとアニメ中に各段のタイルを取りに行って重くなる
      zoomSnap: 1,
      zoomDelta: 1,
      wheelPxPerZoomLevel: 140,
      attributionControl: true,
      preferCanvas: true
    });
    map.attributionControl.setPrefix('');

    // 先に表示範囲を確定させてから、タイルとラベルを載せる
    const pad = pageWidth() + 24;
    const narrow = matchMedia('(max-width:900px)').matches;
    if (narrow) {
      // 地図が画面いっぱいのときは、世界全体ではなく産地が集まる範囲を見せる
      map.fitBounds([[38, -22], [62, 48]], { paddingTopLeft: [0, 0], paddingBottomRight: [0, 120], animate: false });
    } else {
      map.fitBounds([[-58, -170], [76, 178]], { paddingTopLeft: [pad, 72], paddingBottomRight: [24, 96], animate: false });
    }

    L.control.zoom({ position: 'bottomright' }).addTo(map);
    applyTile(state.settings.mapStyle);

    pointsLayer = L.layerGroup().addTo(map);
    ghostLayer = L.layerGroup().addTo(map);

    map.on('click', (ev) => {
      if (!pickMode) return;
      const d = pickDraft || {};
      d.lat = +ev.latlng.lat.toFixed(5);
      d.lon = +ev.latlng.lng.toFixed(5);
      const editing = pickEditingId ? state.entries.find((x) => x.id === pickEditingId) : null;
      stopPick();
      openEntryForm(editing, d);
    });

    window.addEventListener('resize', () => {
      map.invalidateSize();
      positionLegend();
    });

    // 利用者が地図を触ったら、自動の移動はすぐ止める
    map.on('dragstart', () => { if (camPending) camPendingAbort(); });
    map.on('wheel', () => { if (camPending) camPendingAbort(); });
    map.on('mousedown', () => { if (camPending) camPendingAbort(); });

    /* 利用者の操作による拡大縮小でも、動いている間は地名を隠す。
       倍率が変わった瞬間に隠し、止まってから描き直して出す。 */
    let lastUserZoom = map.getZoom();
    map.on('zoom', () => {
      const z = map.getZoom();
      if (Math.abs(z - lastUserZoom) >= 0.002) {
        noteZoomDelta(lastUserZoom, z);
        lastUserZoom = z;
      }
      if (labelPlacer) labelPlacer();
    });
    // ドラッグ中も文字が置いていかれないよう追従させる
    map.on('move', () => { if (labelPlacer) labelPlacer(); });
    map.on('zoomend', () => {
      clearTimeout(zoomingOffTimer);
      // 描き直しが済むのを待ってから、淡く戻す
      zoomingOffTimer = setTimeout(() => setZooming(false), 220);
    });

    /* 同じ産地の点は画面ピクセル基準でずらしているので、
       拡大率が変わったら置き直す。移動のあいだは待って、
       止まってから1回だけ描く（拡大縮小の最中に描くと重い）。 */
    let reflowTimer = null;
    map.on('zoomend moveend', () => {
      clearTimeout(reflowTimer);
      reflowTimer = setTimeout(() => { if (map && map._loaded) renderPoints(); }, 90);
    });
  }

  function positionLegend() {
    const pad = pageWidth();
    const lg = $('#legend'), cap = $('#mapCaption');
    if (lg) lg.style.left = (pad + 24) + 'px';
    if (cap) cap.style.left = (pad + 24) + 'px';
  }

  function applyTile(style) {
    const key = TILES[style] ? style : 'relief';
    const t = TILES[key];
    if (tileLayer) map.removeLayer(tileLayer);
    if (refLayer) { map.removeLayer(refLayer); refLayer = null; }
    tileLayer = L.tileLayer(t.url, {
      attribution: t.attr,
      maxZoom: 18,
      crossOrigin: true,
      // {s} はサブドメイン、{r} は高解像度(Retina)用
      subdomains: t.sub || 'abc',
      detectRetina: true,
      // 拡大・縮小のアニメ中はタイルを差し替えない（既存タイルをCSSで伸縮させて動かす）
      updateWhenZooming: false,
      updateWhenIdle: false,
      // 画面外に余分に持っておく枚数。移動中に白抜けしにくくなる
      keepBuffer: 5
    }).addTo(map);
    document.body.setAttribute('data-map', key);
    const btn = $('#btnMapStyle');
    if (btn) btn.textContent = '地図：' + t.label;
    renderLabels();
  }

  /* ---------- タイルの先読み ----------
     移動先のタイルを先にブラウザへ読み込ませておく。
     実際の移動中は読み込みが終わっているので、白抜けもカクつきも出ない。 */
  const tileCache = new Set();
  function tileUrlFor(lat, lon, zoom) {
    const t = TILES[state.settings.mapStyle] || TILES.relief;
    const n = Math.pow(2, Math.round(zoom));
    const p = map.project(L.latLng(lat, lon), Math.round(zoom)).divideBy(256).floor();
    const x = ((p.x % n) + n) % n;
    const y = p.y;
    if (y < 0 || y >= n) return null;
    return t.url.replace('{z}', Math.round(zoom)).replace('{x}', x).replace('{y}', y);
  }

  function prefetch(bounds, zoom, paddingTiles) {
    if (!map || !bounds || !isFinite(zoom)) return Promise.resolve();
    const z = Math.round(zoom);
    const pad = paddingTiles == null ? 1 : paddingTiles;
    const nw = map.project(bounds.getNorthWest(), z).divideBy(256).floor();
    const se = map.project(bounds.getSouthEast(), z).divideBy(256).floor();
    const jobs = [];
    for (let x = nw.x - pad; x <= se.x + pad; x++) {
      for (let y = Math.max(0, nw.y - pad); y <= se.y + pad; y++) {
        const n = Math.pow(2, z);
        if (y < 0 || y >= n) continue;
        const wx = ((x % n) + n) % n;
        const t = TILES[state.settings.mapStyle] || TILES.relief;
        const url = t.url.replace('{z}', z).replace('{x}', wx).replace('{y}', y);
        if (tileCache.has(url)) continue;
        tileCache.add(url);
        jobs.push(url);
      }
    }
    if (!jobs.length) return Promise.resolve();
    // 全部待つと遅いので、上限時間で打ち切る
    return new Promise((resolve) => {
      let left = jobs.length;
      const done = () => { if (--left <= 0) resolve(); };
      const timer = setTimeout(resolve, 320);
      jobs.forEach((u) => {
        const img = new Image();
        img.onload = img.onerror = () => { done(); if (left <= 0) clearTimeout(timer); };
        img.src = u;
      });
    });
  }

  /* ---------- 日本語の地名 ---------- */
  let labelLayer = null;   // 旧方式の名残（拡大縮小で文字が潰れるため未使用）
  let labelZoomHandler = null;
  let labelDrawnZoom = null;
  let labelDrawnBounds = null;
  let labelDrawTimer = null;
  let labels = [];          // いま描いている文字（緯度経度と HTML を持つ）
  let labelPlacer = null;   // 位置だけ更新する関数（毎フレーム呼ぶ）

  /* 文字を載せる層。地図の拡大縮小の影響を受けない場所に置く */
  function labelHost() {
    const mapEl = document.getElementById('map');
    if (!mapEl) return null;
    let host = mapEl.querySelector('.jp-label-host');
    if (!host) {
      host = document.createElement('div');
      host.className = 'jp-label-host';
      mapEl.appendChild(host);
    }
    return host;
  }

  function renderLabels() {
    if (!map || !window.COUNTRY_LABELS) return;
    if (labelZoomHandler) {
      map.off('zoomend', labelZoomHandler);
      map.off('moveend', labelZoomHandler);
      labelZoomHandler = null;
    }
    // 地図の準備ができていないうちは描かない（初期化途中で呼ばれることがある）
    if (!map._loaded) return;

    labelDrawnZoom = null;
    labelDrawnBounds = null;

    function draw() {
      if (!map || !map._loaded) return;
      labels = [];
      const z = map.getZoom();
      const style = document.body.getAttribute('data-map');
      const night = style === 'photo';
      const halo = night ? 'rgba(18,14,10,.9)' : 'rgba(244,240,230,.95)';
      const size = z >= 4.6 ? 14 : z >= 3.6 ? 13 : 12;
      const placed = [];   // 画面上で重ならないように配置済みの矩形

      /* 地図の上に浮いている操作部品（凡例・案内・ズーム・帰属）の矩形。
         国名がここに乗ると読めなくなるので、最初から避ける。
         画面幅によって位置が変わるため、描くたびに測り直す。 */
      const uiRects = [];
      ['.legend', '#mapCaption', '.leaflet-control-zoom', '.leaflet-control-attribution'].forEach((sel) => {
        const el = document.querySelector(sel);
        if (!el || el.hidden) return;
        const cs = getComputedStyle(el);
        if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) === 0) return;
        const r = el.getBoundingClientRect();
        if (r.width < 4 || r.height < 4) return;
        const host = map.getContainer().getBoundingClientRect();
        // 地図の中の座標に直す
        uiRects.push({
          x: r.left - host.left - 6,
          y: r.top - host.top - 6,
          w: r.width + 12,
          h: r.height + 12
        });
      });

      // 描いた範囲を覚えておく（この範囲内の移動なら描き直さない）
      labelDrawnZoom = z;
      const bounds = map.getBounds();
      labelDrawnBounds = bounds.pad(0.55);
      const inView = (x, y) => bounds.contains([y, x]);

      // 産地の点・未記録の点の位置（ラベルはここを避ける）
      const dots = [];
      state.entries.forEach((e) => {
        if (e.lat == null) return;
        dots.push(map.latLngToContainerPoint([e.lat, e.lon]));
      });

      function tryPlace(name, x, y, cls, px, weight, clampToEdge) {
        const pt = map.latLngToContainerPoint([y, x]);
        // 幅の見積もり：日本語はほぼ全角、記号や小書きは詰める
        let units = 0;
        for (const ch of name) units += /[\u3040-\u30FF\u4E00-\u9FFF\uFF01-\uFF60]/.test(ch) ? 1 : 0.55;
        const w = Math.max(18, units * px * 1.02);
        const h = px + 4;
        // 画面外の国名は端に寄せる（見える範囲に国名を残すため）
        if (clampToEdge) {
          const sz = map.getSize();
          pt.x = Math.min(Math.max(pt.x, 12), sz.x - 12);
          pt.y = Math.min(Math.max(pt.y, 14), sz.y - 14);
        }
        const box = { x: pt.x - w / 2, y: pt.y - h / 2, w: w, h: h };

        // 凡例・案内・ズームなどの上には置かない。
        // ただし消すのではなく、上下左右へ逃がして置き場所を探す。
        const hitsUi = (b) => uiRects.some((u) =>
          b.x < u.x + u.w && b.x + b.w > u.x &&
          b.y < u.y + u.h && b.y + b.h > u.y);

        if (hitsUi(box)) {
          const tries = [
            { dx: 0, dy: -(h + 6) },        // 上
            { dx: 0, dy: (h + 6) },         // 下
            { dx: -(w + 8), dy: 0 },        // 左
            { dx: (w + 8), dy: 0 },         // 右
            { dx: -(w + 8), dy: -(h + 6) }, // 左上
            { dx: (w + 8), dy: -(h + 6) }   // 右上
          ];
          let ok = false;
          for (let i = 0; i < tries.length; i++) {
            const cand = { x: box.x + tries[i].dx, y: box.y + tries[i].dy, w: w, h: h };
            const sz = map.getSize();
            // 画面の外には出さない
            if (cand.x < 4 || cand.y < 4 || cand.x + cand.w > sz.x - 4 || cand.y + cand.h > sz.y - 4) continue;
            if (hitsUi(cand)) continue;
            if (placed.some((p) => cand.x < p.x + p.w + 3 && cand.x + cand.w + 3 > p.x &&
                                    cand.y < p.y + p.h + 2 && cand.y + cand.h + 2 > p.y)) continue;
            box.x = cand.x; box.y = cand.y; ok = true;
            break;
          }
          // どこにも置けなければ、この国名は諦める（UI を汚すよりよい）
          if (!ok) return false;
          pt.x = box.x + w / 2; pt.y = box.y + h / 2;
        }

        const collide = placed.some((p) =>
          box.x < p.x + p.w + 3 && box.x + box.w + 3 > p.x &&
          box.y < p.y + p.h + 2 && box.y + box.h + 2 > p.y);
        if (collide) return false;

        // 産地の点と重なるなら、少し上へ逃がす
        const hitsDot = dots.some((d) =>
          d.x > box.x - 10 && d.x < box.x + box.w + 10 &&
          d.y > box.y - 10 && d.y < box.y + box.h + 10);
        if (hitsDot) {
          box.y -= 16;
          const again = placed.some((p) =>
            box.x < p.x + p.w + 3 && box.x + box.w + 3 > p.x &&
            box.y < p.y + p.h + 2 && box.y + box.h + 2 > p.y);
          if (again) return false;
        }
        placed.push(box);

        // 地図の外側に置く文字なので、緯度経度で持っておく
        const place = clampToEdge ? map.containerPointToLatLng([pt.x, pt.y]) : L.latLng(y, x);
        labels.push({
          latlng: place,
          html: '<span class="jp-label ' + cls + '"' +
            ' style="--halo:' + halo + ';font-size:' + px + 'px">' + esc(name) + '</span>',
          weight: weight,
          x: pt.x, y: pt.y
        });
        return true;
      }
      // 1) 国名（常時）。拡大時は基準点が画面外でも、国土が画面内なら入れる
      const bigBounds = map.getBounds().pad(0.35);
      window.COUNTRY_LABELS
        .filter((c) => (c.major ? true : z >= 3.0))
        .slice()
        .sort((a, b) => (b.major - a.major) || (b.n.length - a.n.length))
        .forEach((c) => {
          const inside = inView(c.x, c.y);
          if (!inside && !bigBounds.contains([c.y, c.x])) return;
          tryPlace(c.n, c.x, c.y, c.major ? 'jp-label--country is-major' : 'jp-label--country', c.major ? size : size - 1, -100, !inside);
        });

      // 2) コーヒー産地の町（拡大すると出る。数が少ないので優先）
      if (z >= 4.0 && window.COFFEE_TOWNS) {
        window.COFFEE_TOWNS.forEach((t) => {
          if (!inView(t.x, t.y)) return;
          tryPlace(t.n, t.x, t.y, 'jp-label--coffee', z >= 6 ? 12 : 11, -60);
        });
      }

      // 3) 都市名（コーヒー産地を置いた残りに入れる）
      if (z >= 4.6 && window.CITY_LABELS) {
        const limit = z >= 6.5 ? 6 : z >= 5.5 ? 4 : z >= 5.0 ? 2 : 1;
        window.CITY_LABELS
          .filter((c) => c.r <= limit && inView(c.x, c.y))
          .sort((a, b) => a.r - b.r)
          .forEach((c) => {
            tryPlace(c.n, c.x, c.y, 'jp-label--city', z >= 6 ? 11 : 10, -40);
          });
      }

      paintLabels();
    }

    /* 地図の外側（重ならない層）に文字を置く。
       位置だけ毎フレーム更新するので、拡大縮小しても文字は潰れない。 */
    function paintLabels() {
      const host = labelHost();
      if (!host) return;
      host.innerHTML = labels.map((l, i) =>
        '<span class="jp-label-slot" data-i="' + i + '" style="z-index:' + (4000 + (l.weight || 0)) + '">' + l.html + '</span>'
      ).join('');
      placeLabels();
    }

    function placeLabels() {
      if (!labels.length) return;
      const host = labelHost();
      if (!host) return;
      const slots = host.children;
      for (let i = 0; i < labels.length; i++) {
        const el = slots[i];
        if (!el) continue;
        const p = map.latLngToContainerPoint(labels[i].latlng);
        el.style.transform = 'translate(' + Math.round(p.x) + 'px,' + Math.round(p.y) + 'px) translate(-50%,-50%)';
      }
    }

    // カメラワークと通常の移動の両方から呼べるようにする
    labelPlacer = placeLabels;

    draw();
    // 拡大率が変わったときだけ描き直す。同じ倍率での移動ではラベルを動かすだけ。
    labelZoomHandler = () => {
      if (!map || !map._loaded) return;
      const z = map.getZoom();
      const needRedraw = labelDrawnZoom == null ||
        Math.abs(z - labelDrawnZoom) > 0.01 ||
        !labelDrawnBounds ||
        !labelDrawnBounds.contains(map.getBounds());
      if (!needRedraw) return;
      clearTimeout(labelDrawTimer);
      labelDrawTimer = setTimeout(draw, 90);
    };
    map.on('zoomend', labelZoomHandler);
    map.on('moveend', labelZoomHandler);
    // ゴースト点もズームに応じて間引く（拡大率が変わったときだけ）
    map.on('zoomend', () => { if (window.__ghostRefresh) window.__ghostRefresh(); });
  }

  function cycleTile() {
    const order = ['relief', 'terrain', 'photo'];
    const next = order[(order.indexOf(state.settings.mapStyle) + 1) % order.length];
    state.settings.mapStyle = next;
    applyTile(next);
    persist();
    toast('地図を「' + TILES[next].label + '」にしました');
  }

  /* 同じ産地の記録が重ならないように、地図の上で少しずつずらす。
     ずらす量は「画面のピクセル」で決める。緯度経度で固定すると、
     拡大したときに間延びし、縮小したときに潰れて重なるため。

     並べ方は「花びら」型。1件目は中心、2件目からは中心の周りを
     時計回りに回りながら外へ広がる。何件飲んだ産地かが一目で分かる。 */

  function displayPositions(entries) {
    if (!map) return entries.map((e) => [e.lat, e.lon]);

    // 同じ場所とみなす単位（小数2桁 ≒ 1km 四方）
    const groups = new Map();
    entries.forEach((e, i) => {
      const key = (e.lat || 0).toFixed(2) + ',' + (e.lon || 0).toFixed(2);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(i);
    });

    const out = entries.map((e) => [e.lat, e.lon]);

    groups.forEach((idxs) => {
      if (idxs.length === 1) return;

      // 間隔は「一番大きい点の直径＋余白」で決める。
      // 実際の半径は描画側で touchBonus（指操作なら+3.5）が足されるので、それも含める。
      const touchBonus = matchMedia('(pointer:coarse)').matches ? 3.5 : 0;
      let maxR = 8;
      idxs.forEach((i) => {
        maxR = Math.max(maxR, 5 + clamp(entries[i].rating || 5, 1, 10) * 0.62 + touchBonus);
      });
      const step = maxR * 2 + 6;                 // 直径＋すきま

      // 周ごとの定員。内側から 6, 12, 18 と増やす
      const perRing = (ring) => (ring === 1 ? 6 : 6 * ring);

      idxs.forEach((idx, n) => {
        if (n === 0) return;                     // 1件目は中心のまま

        // n件目が何周目の何個目かを求める。
        // 「中心の1件 + 内側の周の合計」を引いた残りが、その周での順番になる。
        let ring = 1;
        let startOfRing = 1;                     // その周が始まる通し番号（中心の次は 1）
        while (n >= startOfRing + perRing(ring)) {
          startOfRing += perRing(ring);
          ring++;
        }
        const k = n - startOfRing;               // 周の中での順番（0始まり）
        const ang = (k / perRing(ring)) * Math.PI * 2 - Math.PI / 2;

        const dx = Math.cos(ang) * step * ring;
        const dy = Math.sin(ang) * step * ring;

        // 画面のピクセルを緯度経度に直す（拡大率に自動で追従する）
        const pt = map.latLngToContainerPoint([entries[idx].lat, entries[idx].lon]);
        const moved = map.containerPointToLatLng([pt.x + dx, pt.y + dy]);
        out[idx] = [moved.lat, moved.lng];
      });
    });

    return out;
  }

  /* 地図の点を記録IDから引けるようにする（一覧と地図を連動させる） */
  let markerById = {};

  function renderPoints() {
    markerById = {};
    if (!map) return;
    pointsLayer.clearLayers();
    const vis = new Set(visibleEntries().map((e) => e.id));
    const pos = displayPositions(state.entries);

    state.entries.forEach((e, i) => {
      const selected = e.id === view.selectedId;
      const dim = !vis.has(e.id);
      const col = elevColor(e.elevation);
      const base = 5 + (clamp(e.rating || 5, 1, 10) * 0.62);
      // 指で操作する画面では点を大きめにして押しやすくする
      const touchBonus = matchMedia('(pointer:coarse)').matches ? 3.5 : 0;

      if (selected) {
        L.circleMarker(pos[i], {
          radius: base + 8 + touchBonus, color: col, weight: 1.2, opacity: dim ? .2 : .7,
          fillColor: col, fillOpacity: 0.09, interactive: false
        }).addTo(pointsLayer);
      }

      const m = L.circleMarker(pos[i], {
        radius: (selected ? base + 1.5 : base) + touchBonus,
        color: selected ? '#1F1A15' : 'rgba(31,26,21,.72)',
        weight: selected ? 1.8 : 1.1,
        opacity: dim ? 0.22 : 1,
        fillColor: col,
        fillOpacity: dim ? 0.15 : 1
      }).addTo(pointsLayer);

      m.bindTooltip(
        '<span class="tip-name">' + esc(e.originName) + (e.farm ? ' · ' + esc(e.farm) : '') + '</span>' +
        '<span class="tip-row">' + esc([e.roaster || '焙煎所 未入力', rName(e.roast)].join(' / ')) + '</span>' +
        '<span class="tip-row"><b>' + esc(pName(e.process)) + '</b> · ' + (e.elevation || '—') + 'm · <b>' + (e.rating || 0) + '</b>/10</span>',
        { className: 'pt-tip', direction: 'top', offset: [0, -base - 6], sticky: false, opacity: 1 }
      );
      m.on('mouseover', () => {
        if (!selected) m.setStyle({ weight: 1.6, color: '#1F1A15' });
        // 一覧側の行も一緒に強調する
        const row = document.querySelector('.entry[data-id="' + e.id + '"]');
        if (row) row.classList.add('is-hover');
      });
      m.on('mouseout', () => {
        if (!selected) m.setStyle({ weight: 0.8, color: 'rgba(31,26,21,.55)' });
        const row = document.querySelector('.entry[data-id="' + e.id + '"]');
        if (row) row.classList.remove('is-hover');
      });
      m.on('click', () => selectEntry(e.id));
      markerById[e.id] = m;
    });

    const cap = $('#mapCaption');
    if (cap) {
      // APIキーが未設定なら、透かしが入る理由を先に伝える
      if (!CARTO_KEY) {
        cap.hidden = false;
        cap.innerHTML = '地図の透かしを消すには、無料のAPIキーが必要です。' +
          '<br><span class="fine">README の「地図のキー」を見てください</span>';
        cap.classList.add('map-caption--warn');
      } else {
        cap.hidden = state.entries.length > 0;
        cap.classList.remove('map-caption--warn');
      }
    }

    renderGhosts();
  }

  /* 未記録の産地を淡く置く。押すとその産地の記録を書き始められる。
     150地点あるため、広域表示では格子状に一部だけ残し、拡大すると全点を出す。 */
  function renderGhosts() {
    if (!ghostLayer) return;
    ghostLayer.clearLayers();
    if (!map || !map._loaded) return;
    const recorded = new Set(state.entries.map((e) => e.originId));
    const z = map.getZoom();
    // 画面の粗い格子に1点ずつ（近接する産地は代表1つにまとめる）
    const cell = z >= 7 ? 0 : z >= 5 ? 26 : z >= 3.5 ? 44 : 64;
    const taken = new Set();
    const pending = allOrigins()
      .filter((o) => !recorded.has(o.id))
      .sort((a, b) => (b.pop || 0) - (a.pop || 0));   // 有名な産地を代表に残す
    pending.forEach((o) => {
      const pt = map.latLngToContainerPoint([o.lat, o.lon]);
      const key = cell ? Math.floor(pt.x / cell) + ':' + Math.floor(pt.y / cell) : o.id;
      if (cell && taken.has(key)) return;
      taken.add(key);
      const m = L.circleMarker([o.lat, o.lon], {
        radius: 3.5,
        color: '#A2937C', weight: 1, opacity: 0.55,
        fillColor: '#A2937C', fillOpacity: 0.10
      }).addTo(ghostLayer);
      m.bindTooltip('<span class="tip-name">' + esc(o.name) + '</span>' +
        '<span class="tip-row">まだ記録がありません · 押すと記録を始めます</span>',
        { className: 'pt-tip', direction: 'top', offset: [0, -9], opacity: 1 });
      m.on('mouseover', () => m.setStyle({ opacity: 0.9, fillOpacity: 0.2, weight: 1.4 }));
      m.on('mouseout', () => m.setStyle({ opacity: 0.55, fillOpacity: 0.10, weight: 1 }));
      m.on('click', () => openEntryForm(null, {
        originId: o.id, lat: o.lat, lon: o.lon, elevation: o.elev, __editingId: null
      }));
    });
  }
  window.__ghostRefresh = renderGhosts;

  /* ============================================================
     一覧
     ============================================================ */
  function entryRow(e) {
    const col = elevColor(e.elevation);
    const hasThumb = e.photos && e.photos.length;
    const src = hasThumb ? e.photos[e.mainPhoto || 0] : null;
    const d = e.drankOn || '';
    const dateBits = d ? [d.slice(0, 4), d.slice(5, 7) + '.' + d.slice(8, 10)] : ['', ''];
    return '<button class="entry' + (e.id === view.selectedId ? ' is-on' : '') + '" data-id="' + esc(e.id) + '">' +
      '<span class="entry-date">' +
        '<span class="y">' + esc(dateBits[0]) + '</span>' +
        '<span class="md">' + esc(dateBits[1]) + '</span>' +
      '</span>' +
      '<span class="entry-body">' +
        '<span class="entry-head">' +
          '<span class="entry-name">' + esc(e.originName) + (e.farm ? ', ' + esc(e.farm) : '') + '</span>' +
          '<span class="entry-score"' + ((e.rating || 0) >= 8 ? ' data-high="1"' : '') + '>' + (e.rating || 0) + '</span>' +
        '</span>' +
        '<span class="entry-line">' + esc([e.roaster || '焙煎所 未入力', pName(e.process), rName(e.roast)].join(' · ')) + '</span>' +
        (e.note ? '<span class="entry-note">' + esc(e.note) + '</span>' : '') +
        '<span class="entry-meta"><i class="swatch" style="background:' + col + '"></i>' + (e.elevation || '—') + 'm' +
          '<span class="sep">/</span>' + esc(e.country || '') +
          (hasThumb ? '<span class="sep">/</span>写真 ' + e.photos.length : '') +
        '</span>' +
      '</span>' +
      (src ? '<img class="entry-thumb" src="' + src + '" alt="">' : '') +
      '</button>';
  }

  function renderList() {
    const list = visibleEntries();
    const box = $('#entryList');
    $('#countEntries').textContent = state.entries.length;

    // 記録が無いときは、絞り込みと分類タブを出さない
    const hasAny = state.entries.length > 0;
    $('#pageFilters').hidden = !hasAny;
    $('[data-tab="groups"]').hidden = !hasAny;
    const tabRank = $('[data-tab="rank"]');
    if (tabRank) tabRank.hidden = !hasAny;

    if (!hasAny) {
      box.innerHTML =
        '<div class="empty-wrap">' +
          '<div class="empty">' +
            '<p class="empty-eyebrow">最初の一杯</p>' +
            '<p class="empty-title">まだ記録がありません</p>' +
            '<p class="empty-text">飲み終わったパッケージから、産地・精製・焙煎所を書き留めておくと、世界地図に自分の足跡が残ります。</p>' +
            '<ol class="empty-steps">' +
              '<li><b>「記録する」</b>を押す</li>' +
              '<li>産地を選ぶと、地図の位置と標高が入る</li>' +
              '<li>パッケージの写真を添えて保存する</li>' +
            '</ol>' +
            '<div class="empty-actions">' +
              '<button class="link-btn" id="btnSample" type="button">まずサンプルで試す</button>' +
            '</div>' +
            '<p class="empty-note">サンプルは、あとから設定でまとめて消せます。</p>' +
          '</div>' +
        '</div>';
      const b = $('#btnSample');
      if (b) b.onclick = () => {
        const n = seedSamples();
        if (!n) { toast('サンプルはすでに入っています'); return; }
        persist();
        toast('サンプルを' + n + '件入れました');
      };
      return;
    }
    if (!list.length) {
      box.innerHTML = '<div class="empty-wrap"><p class="empty-title">該当する記録がありません</p>' +
        '<p class="empty-text">検索語を短くするか、絞り込みを「すべて」に戻してみてください。</p>' +
        '<button class="btn-quiet" id="btnResetFilter" type="button">絞り込みを解除</button></div>';
      $('#btnResetFilter').onclick = () => {
        view.search = ''; view.process = ''; view.roast = '';
        $('#search').value = ''; $('#filterProcess').value = ''; $('#filterRoast').value = '';
        render();
      };
      return;
    }
    box.innerHTML = list.map(entryRow).join('');
    $$('.entry', box).forEach((el) => {
      el.addEventListener('click', () => selectEntry(el.dataset.id));
      // 一覧にカーソルを乗せたら、地図の同じ点を浮き上がらせる
      el.addEventListener('mouseenter', () => {
        const m = markerById[el.dataset.id];
        if (m && el.dataset.id !== view.selectedId) m.setStyle({ weight: 2.2, color: '#1F1A15' });
        el.classList.add('is-hover');
      });
      el.addEventListener('mouseleave', () => {
        const m = markerById[el.dataset.id];
        if (m && el.dataset.id !== view.selectedId) m.setStyle({ weight: 1.1, color: 'rgba(31,26,21,.72)' });
        el.classList.remove('is-hover');
      });
    });
  }

  /* ============================================================
     産地の一覧（150地域。国別にまとめ、記録の有無と検索を効かせる）
     ============================================================ */
  function renderOrigins() {
    const box = $('#originList2');
    if (!box) return;
    const q = view.search.trim().toLowerCase();
    const kana = (s) => String(s || '').replace(/[\u3041-\u3096]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 0x60));
    const nq = kana(q).replace(/[\s　・,、']/g, '');
    const cnt = {};
    state.entries.forEach((e) => { cnt[e.originId] = (cnt[e.originId] || 0) + 1; });

    const rows = allOrigins().filter((o) => {
      if (!nq) return true;
      const hay = kana([o.name, o.country, o.region, o.alias || '', o.flavor].join(' ')).toLowerCase().replace(/[\s　・,、']/g, '');
      return hay.indexOf(nq) >= 0;
    });
    $('#countOrigins').textContent = allOrigins().length;

    if (!rows.length) {
      box.innerHTML = '<p class="org-empty">「' + esc(view.search) + '」に一致する産地はありません。</p>';
      return;
    }
    const byCountry = {};
    rows.forEach((o) => { (byCountry[o.country] = byCountry[o.country] || []).push(o); });
    const recorded = Object.keys(byCountry).filter((c) => byCountry[c].some((o) => cnt[o.id]));

    const countryBlock = (c) => {
      const list = byCountry[c].slice().sort((a, b) =>
        (cnt[b.id] || 0) - (cnt[a.id] || 0) || (b.pop || 0) - (a.pop || 0) || a.name.localeCompare(b.name, 'ja'));
      return '<section class="org-country">' +
        '<button class="org-cty" type="button" aria-expanded="true">' + esc(c) +
          '<span class="org-cty-n">' + list.length + '</span>' +
          '<span class="org-cty-caret" aria-hidden="true"></span>' +
        '</button>' +
        '<div class="org-rows">' + list.map((o) => {
          const n = cnt[o.id] || 0;
          return '<button class="org-row' + (n ? ' is-drunk' : '') + '" type="button" data-oid="' + esc(o.id) + '">' +
            '<i class="org-dot" style="background:' + elevColor(o.elev) + '"></i>' +
            '<span class="org-name">' + esc(o.name) + '</span>' +
            (n ? '<span class="org-cnt">' + n + '</span>' : '') +
            '<span class="org-alt">' + esc((o.alt || '').replace(/m$/, '')) + '</span>' +
            '<span class="org-flv">' + esc(o.flavor) + '</span>' +
          '</button>';
        }).join('') + '</div></section>';
    };

    box.innerHTML =
      (recorded.length ? '<p class="org-head">飲んだ産地</p>' + recorded.map(countryBlock).join('') : '') +
      '<p class="org-head">すべての産地<span class="org-head-n">' + rows.length + '</span></p>' +
      Object.keys(byCountry).filter((c) => recorded.indexOf(c) === -1).map(countryBlock).join('');

    $$('.org-row', box).forEach((el) => {
      el.addEventListener('click', () => {
        const o = originById(el.dataset.oid);
        if (!o) return;
        const first = state.entries.find((e) => e.originId === o.id);
        if (first) selectEntry(first.id);
        else {
          // 記録が無い産地は点だけ寄せる（フォームを開いたあと詳細パネルは出ない）
          flyToEntry({ lat: o.lat, lon: o.lon });
          openEntryForm(null, { originId: o.id, lat: o.lat, lon: o.lon, elevation: o.elev, __editingId: null });
        }
      });
    });
    $$('.org-cty', box).forEach((btn) => {
      btn.addEventListener('click', () => {
        const sec = btn.closest('.org-country');
        const closed = sec.classList.toggle('is-closed');
        btn.setAttribute('aria-expanded', closed ? 'false' : 'true');
      });
    });
  }

  /* ============================================================
     分類
     ============================================================ */
  function groupKey(e) {
    switch (view.groupBy) {
      case 'roaster': return e.roaster || '焙煎所 未入力';
      case 'process': return pName(e.process);
      case 'roast': return rName(e.roast);
      default: return e.country || '産地 不明';
    }
  }
  function groupSub(e) {
    // グループ見出しで国名は出ているので、行では繰り返さない
    switch (view.groupBy) {
      case 'roaster': return [e.region, e.farm].filter(Boolean).join(' / ') || e.originName;
      case 'process': return [e.originName, e.roaster].filter(Boolean).join(' · ');
      case 'roast': return [e.originName, pName(e.process)].filter(Boolean).join(' · ');
      default: return [e.region, e.farm].filter(Boolean).join(' / ') || e.originName;
    }
  }

  /* ============================================================
     順位（ランキング）
     総合評価と、味の6項目それぞれで並べ替える。
     味の項目は「好み」ではなく「特徴」なので、高い順に並べるだけでは
     「好き」を意味しない。だから見出しに特徴の言葉を添えて、
     何の順位なのかが分かるようにする。
     ============================================================ */

  const TASTE_NAMES = {
    aroma: '香り', acidity: '酸味', sweet: '甘み',
    body: 'コク', bitter: '苦味', after: '後味'
  };

  function renderRank() {
    const box = $('#rankList');
    if (!box) return;

    const all = visibleEntries();
    const key = view.rankBy || 'rating';
    const isTaste = key !== 'rating';

    // 味の項目は、その項目を入力した記録だけを対象にする（未入力で並ぶと意味がない）
    let list = all.filter((e) => {
      if (!isTaste) return true;
      return e.taste && e.taste[key] != null;
    });

    $('#countRank').textContent = list.length;

    if (!state.entries.length) {
      box.innerHTML = '<div class="empty-wrap"><div class="empty">' +
        '<p class="empty-eyebrow">順位</p>' +
        '<p class="empty-title">まだ並べる記録がない</p>' +
        '<p class="empty-text">記録が増えると、評価の高い順や、香り・酸味など味ごとの順位がここに出ます。</p>' +
        '</div></div>';
      return;
    }

    if (!list.length) {
      box.innerHTML = '<div class="empty-wrap">' +
        '<p class="empty-title">' + esc(TASTE_NAMES[key] || '') + 'の記録がない</p>' +
        '<p class="empty-text">この項目を入れた記録がまだありません。記録の「味の内訳」で入れると、ここに順位が出ます。</p>' +
        '</div>';
      return;
    }

    // 高い順。同点は評価、それも同じなら新しい順
    list = list.slice().sort((a, b) => {
      const av = isTaste ? clamp(a.taste[key], 1, 9) : (a.rating || 0);
      const bv = isTaste ? clamp(b.taste[key], 1, 9) : (b.rating || 0);
      if (bv !== av) return bv - av;
      if ((b.rating || 0) !== (a.rating || 0)) return (b.rating || 0) - (a.rating || 0);
      return String(b.drankOn || b.createdAt || '').localeCompare(String(a.drankOn || a.createdAt || ''));
    });

    // 見出し（何の順位か）
    const head = isTaste
      ? '<div class="rank-head"><span class="rank-head-title">' + esc(TASTE_NAMES[key]) + 'が強い順</span>' +
        '<span class="rank-head-note">' + list.length + '件（この項目を入れた記録）</span></div>'
      : '<div class="rank-head"><span class="rank-head-title">評価の高い順</span>' +
        '<span class="rank-head-note">' + list.length + '件</span></div>';

    // 同点は同じ順位にする
    let rank = 0, prev = null;
    const rows = list.slice(0, 60).map((e, i) => {
      const val = isTaste ? clamp(e.taste[key], 1, 9) : (e.rating || 0);
      if (prev === null || val !== prev) { rank = i + 1; prev = val; }
      const max = isTaste ? 9 : 10;
      const pct = Math.round((val / max) * 100);
      const col = elevColor(e.elevation);
      const medal = rank === 1 ? ' is-first' : rank === 2 ? ' is-second' : rank === 3 ? ' is-third' : '';
      return '<button class="rank-row' + medal + '" data-id="' + esc(e.id) + '" type="button">' +
        '<span class="rank-num">' + rank + '</span>' +
        '<span class="rank-body">' +
          '<span class="rank-name">' + esc(e.originName) + (e.farm ? ', ' + esc(e.farm) : '') + '</span>' +
          '<span class="rank-sub">' + esc([e.roaster || '焙煎所 未入力', pName(e.process), rName(e.roast)].join(' · ')) + '</span>' +
          '<span class="rank-bar"><i style="width:' + pct + '%;background:' + col + '"></i></span>' +
        '</span>' +
        '<span class="rank-val">' + val + '<span class="of">/' + max + '</span></span>' +
      '</button>';
    }).join('');

    const more = list.length > 60
      ? '<div class="rank-more">ほか ' + (list.length - 60) + ' 件（絞り込みで減らせます）</div>'
      : '';

    box.innerHTML = head + '<div class="rank-list">' + rows + '</div>' + more;

    $$('.rank-row', box).forEach((el) => {
      el.addEventListener('click', () => selectEntry(el.dataset.id));
      el.addEventListener('mouseenter', () => {
        const m = markerById[el.dataset.id];
        if (m && el.dataset.id !== view.selectedId) m.setStyle({ weight: 2.2, color: '#1F1A15' });
      });
      el.addEventListener('mouseleave', () => {
        const m = markerById[el.dataset.id];
        if (m && el.dataset.id !== view.selectedId) m.setStyle({ weight: 1.1, color: 'rgba(31,26,21,.72)' });
      });
    });
  }

  function renderGroups() {
    const groups = new Map();
    visibleEntries().forEach((e) => {
      const k = groupKey(e);
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(e);
    });
    const arr = Array.from(groups.entries()).sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0], 'ja'));
    $('#countGroups').textContent = arr.length;

    if (!state.entries.length) {
      $('#groupList').innerHTML = '<div class="empty-wrap"><p class="empty-title">まだ分類する記録がありません</p>' +
        '<p class="empty-text">記録が増えると、産地・焙煎所・精製・焙煎度ごとにここでまとまります。</p></div>';
      return;
    }

    $('#groupList').innerHTML = arr.map(([name, items]) => {
      const avg = (items.reduce((s, x) => s + (x.rating || 0), 0) / items.length).toFixed(1);
      const rows = items.map((e) =>
        '<button class="group-row" data-id="' + esc(e.id) + '">' +
          '<span class="gr-name">' + esc(groupSub(e)) + '</span>' +
          '<span class="gr-meta">' + (e.elevation || '—') + 'm</span>' +
          '<span class="gr-score">' + (e.rating || 0) + '</span>' +
        '</button>').join('');
      return '<div class="group">' +
        '<div class="group-head">' +
          '<span class="group-name">' + esc(name) + '</span>' +
          '<span class="group-count">' + items.length + '件</span>' +
          '<span class="group-avg">平均 ' + avg + '</span>' +
        '</div>' + rows + '</div>';
    }).join('');

    $$('#groupList .group-row').forEach((r) => r.addEventListener('click', () => selectEntry(r.dataset.id)));
  }

  /* ============================================================
     詳細
     ============================================================ */
  function renderDetail() {
    const box = $('#detail');
    const e = state.entries.find((x) => x.id === view.selectedId);
    if (!e) { box.hidden = true; box.innerHTML = ''; return; }

    const col = elevColor(e.elevation);
    const main = e.photos && e.photos.length ? e.photos[e.mainPhoto || 0] : null;
    const origin = originById(e.originId);
    const ticks = Array.from({ length: 9 }, () => '<i></i>').join('');

    box.hidden = false;
    box.innerHTML =
      '<div class="detail-top">' +
        '<div>' +
          '<p class="detail-kicker">' + esc([e.country, e.region].filter(Boolean).join(' / ') || '産地') + '</p>' +
          '<h2 class="detail-name">' + esc(e.originName) + '</h2>' +
          (e.farm ? '<p class="detail-farm">' + esc(e.farm) + '</p>' : '') +
        '</div>' +
        '<button class="link-btn" data-act="close" type="button">閉じる</button>' +
      '</div>' +

      '<div class="detail-scroll">' +
        (main ? '<div class="detail-photo"><img src="' + main + '" alt="パッケージ写真" data-zoom="1"></div>' : '') +
        ((e.photos || []).length > 1 ?
          '<div class="photo-strip">' + e.photos.map((p, i) =>
            '<button type="button" class="' + (i === (e.mainPhoto || 0) ? 'is-on' : '') + '" data-photo="' + i + '" aria-label="写真' + (i + 1) + 'を表示"><img src="' + p + '" alt=""></button>'
          ).join('') + '</div>' : '') +

        '<div class="detail-body">' +
          '<div class="score-block">' +
            '<div class="score-line">' +
              '<span class="score-value">' + (e.rating || 0) + '</span>' +
              '<span class="score-of">/ 10</span>' +
              '<span class="score-word">' + esc(ratingWord(e.rating)) + '</span>' +
            '</div>' +
            '<div class="score-scale"><div class="score-ticks">' + ticks + '</div>' +
              '<div class="score-marker" style="left:' + clamp((e.rating || 1) * 10, 0, 100) + '%"></div></div>' +
            '<div class="score-ends"><span>合わなかった</span><span>生涯の一杯</span></div>' +
          '</div>' +

          (e.note ? '<p class="detail-note"><span class="q">「</span>' + esc(e.note) + '<span class="q">」</span></p>' : '') +

          tasteProfileHTML(e) +

          brewHTML(e) +

          '<dl class="spec">' +
            '<div><dt>焙煎所</dt><dd>' + esc(e.roaster || '—') + '</dd></div>' +
            '<div><dt>精製方法</dt><dd>' + esc(pName(e.process)) +
              (processById(e.process) && processById(e.process).desc ? '<br><span class="fine">' + esc(processById(e.process).desc) + '</span>' : '') + '</dd></div>' +
            '<div><dt>焙煎度</dt><dd>' + esc(rName(e.roast)) + '</dd></div>' +
            '<div><dt>品種</dt><dd>' + esc(e.varietal || '—') + '</dd></div>' +
            '<div><dt>飲んだ日</dt><dd class="mono">' + fmtDate(e.drankOn) + '</dd></div>' +
            '<div><dt>標高</dt><dd>' + (e.elevation || '—') + 'm' +
              (origin && origin.alt ? ' <span class="fine">（' + esc(origin.alt) + '）</span>' : '') + '</dd></div>' +
            '<div><dt>座標</dt><dd class="mono">' + (e.lat || 0).toFixed(3) + ', ' + (e.lon || 0).toFixed(3) + '</dd></div>' +
          '</dl>' +

          '<div class="elev-block">' +
            '<div class="elev-track"><span class="elev-mark" style="left:' + elevPercent(e.elevation) + '%"></span></div>' +
            '<div class="elev-labels"><span>600m</span><span>1,200</span><span>1,800</span><span>2,300m</span></div>' +
            '<p class="fine" style="margin:8px 0 0;font-size:12px;color:var(--ink-3)">この記録の色 <i style="display:inline-block;width:8px;height:8px;border-radius:50%;background:' + col + '"></i> は標高 ' + (e.elevation || 0) + 'm に対応します</p>' +
          '</div>' +
        '</div>' +
      '</div>' +

      '<div class="detail-actions">' +
        '<span class="swipe-hint" aria-hidden="true">' + swipeHint(e) + '</span>' +
        '<button class="link-btn" data-act="fly" type="button">地図で示す</button>' +
        '<button class="link-btn" data-act="edit" type="button">編集</button>' +
        '<span class="spacer"></span>' +
        '<button class="danger-link" data-act="del" type="button">削除</button>' +
      '</div>';

    $$('[data-act]', box).forEach((b) => {
      b.addEventListener('click', () => {
        const act = b.dataset.act;
        if (act === 'close') selectEntry(null);
        if (act === 'fly') flyToEntry(e);
        if (act === 'edit') openEntryForm(e);
        if (act === 'del') deleteEntry(e);
      });
    });
    $$('[data-photo]', box).forEach((b) => {
      b.addEventListener('click', () => {
        e.mainPhoto = +b.dataset.photo;
        persist({ render: false });
        renderDetail();
      });
    });
    const zoom = $('[data-zoom]', box);
    if (zoom) zoom.addEventListener('click', () => openLightbox(main));

    // 淹れた条件を使い回して新しい記録を作る
    $$('[data-reuse]', box).forEach((b) => {
      b.addEventListener('click', () => {
        let brew = null;
        try { brew = JSON.parse(b.dataset.reuse.replace(/&quot;/g, '"')); } catch (err) { brew = null; }
        openEntryForm(null, {
          originId: e.originId, lat: e.lat, lon: e.lon, elevation: e.elevation,
          process: e.process, roast: e.roast, roaster: e.roaster,
          brew: brew, __editingId: null
        });
      });
    });

    // 左右のスワイプで、一覧の前後の記録へ移る
    bindDetailSwipe(box, e);
  }

  /* ============================================================
     詳細パネルのスワイプ
     指で左右に払うと、一覧の並び順で前後の記録に切り替わる。
     地図の操作と取り合いにならないよう、詳細パネルの中だけで受ける。
     ============================================================ */

  /* 「3 / 8」のように、いま何件目かを出す。スワイプできる手がかりにもなる */
  function swipeHint(e) {
    const list = visibleEntries();
    const i = list.findIndex((x) => x.id === e.id);
    if (i < 0 || list.length < 2) return '';
    return '<span class="swipe-hint-arrows">‹</span>' +
      '<span class="swipe-hint-num">' + (i + 1) + '<span class="of">/' + list.length + '</span></span>' +
      '<span class="swipe-hint-arrows">›</span>';
  }

  function bindDetailSwipe(box, e) {
    // パネル全体で受ける。本文の外（ヘッダ・写真・評価の帯）でも払えるようにする。
    // ただしボタンやスライダーの上では邪魔しない。
    const target = box;
    let sx = 0, sy = 0, tracking = false, moved = false;

    const onStart = (ev) => {
      if (ev.touches && ev.touches.length !== 1) { tracking = false; return; }
      // 操作部品の上から始まったら無視する
      const t0 = ev.target;
      if (t0 && t0.closest && t0.closest('button, a, input, select, textarea, [data-act], [data-photo]')) {
        tracking = false;
        return;
      }
      const t = ev.touches ? ev.touches[0] : ev;
      sx = t.clientX; sy = t.clientY;
      tracking = true; moved = false;
    };
    const onMove = (ev) => {
      if (!tracking) return;
      const t = ev.touches ? ev.touches[0] : ev;
      const dx = t.clientX - sx, dy = t.clientY - sy;
      // 横に十分動いて、縦より横が大きいときだけ「払った」とみなす
      if (Math.abs(dx) > 12 && Math.abs(dx) > Math.abs(dy) * 1.4) moved = true;
    };
    const onEnd = (ev) => {
      if (!tracking) return;
      tracking = false;
      const t = (ev.changedTouches && ev.changedTouches[0]) || ev;
      const dx = t.clientX - sx, dy = t.clientY - sy;
      if (!moved || Math.abs(dx) < 56 || Math.abs(dx) < Math.abs(dy) * 1.4) return;

      const list = visibleEntries();
      const i = list.findIndex((x) => x.id === e.id);
      if (i < 0) return;
      // 左へ払う = 次の記録、右へ払う = 前の記録
      const next = dx < 0 ? list[i + 1] : list[i - 1];
      if (!next) {
        toast(dx < 0 ? 'これが最後の記録です' : 'これが最初の記録です');
        return;
      }
      selectEntry(next.id);
    };

    target.addEventListener('touchstart', onStart, { passive: true });
    target.addEventListener('touchmove', onMove, { passive: true });
    target.addEventListener('touchend', onEnd, { passive: true });

    // マウスでも試せるように（PCでの確認用）
    target.addEventListener('mousedown', (ev) => { if (ev.button === 0) onStart(ev); });
    target.addEventListener('mousemove', onMove);
    target.addEventListener('mouseup', onEnd);
  }

  function openLightbox(src) {
    const lb = $('#lightbox');
    lb.innerHTML = '<img src="' + src + '" alt="">';
    lb.hidden = false;
    lb.onclick = () => { lb.hidden = true; lb.innerHTML = ''; };
  }

  /* ---------------- 味の内訳と淹れた条件の表示 ---------------- */
  function tasteProfileHTML(e) {
    const t = e.taste || {};
    const rows = (G.tastes || []).filter((x) => t[x.id] != null);
    if (!rows.length) return '';

    const bars = rows.map((x) => {
      const v = clamp(t[x.id], 1, 9);          // 1..9
      const pct = (v - 1) / 8 * 100;
      return '<div class="tp-row">' +
        '<span class="tp-name">' + esc(x.name) + '</span>' +
        '<span class="tp-track"><i style="width:' + pct + '%"></i></span>' +
        '<span class="tp-num">' + v + '</span>' +
      '</div>';
    }).join('');

    return '<div class="taste-profile">' +
      '<div class="tp-head"><span>味の内訳</span><span class="fine">1〜9</span></div>' +
      bars + '</div>';
  }

  function brewHTML(e) {
    const b = e.brew;
    if (!b) return '';
    const m = (G.methods || []).find((x) => x.id === b.method);
    const g = (G.grinds || []).find((x) => x.id === b.grind);
    const json = JSON.stringify(b).replace(/"/g, '&quot;');

    let time = '';
    if (b.timeSec != null && b.timeSec > 0) {
      const mm = Math.floor(b.timeSec / 60), ss = b.timeSec % 60;
      time = mm > 0 ? mm + '分' + (ss ? ss + '秒' : '') : ss + '秒';
    }

    const items = [
      ['淹れ方', m ? m.name : (b.method || '—')],
      ['粉', b.dose != null ? b.dose + 'g' : null],
      ['湯量', b.water != null ? b.water + 'g' : null],
      ['抽出量', b.yield != null ? b.yield + 'g' : null],
      ['比率', b.ratio ? '1:' + b.ratio : null],
      ['湯温', b.temp != null ? b.temp + '℃' : null],
      ['挽き目', g ? g.name : null],
      ['時間', time || null],
      ['グラインダー', b.grinder || null]
    ].filter((x) => x[1]);

    const rows = items.map(([k, v]) => '<div><dt>' + esc(k) + '</dt><dd>' + esc(v) + '</dd></div>').join('');

    return '<div class="brew-recipe">' +
      '<div class="br-head"><span>淹れた条件</span>' +
        '<button class="link-btn" data-reuse="' + json + '" type="button">この条件で新しく記録</button>' +
      '</div>' +
      '<dl class="spec spec--brew">' + rows + '</dl>' +
    '</div>';
  }

  function selectEntry(id, opts) {
    opts = opts || {};
    view.selectedId = id;
    renderList();
    renderDetail();
    renderPoints();
    if (id && opts.fly !== false) flyToEntry(state.entries.find((x) => x.id === id));
  }

  /* ---------------- 地図の移動 ----------------
     目的地がすでに画面に入っていれば、同じ拡大率のまま滑らかに移す。
     入っていなければ、一度引いて地理的な位置関係を見せてから寄る。 */

  /* ---------------- 地図のカメラワーク ----------------
     移動は「出発で速く、遠ざかるほど遅く、寄せ始めると速く、着地で静かに」なる
     速度カーブで動かす。位置は速度の積分で決まるので、加速度が連続になり機械的に見えない。
     ライブラリの flyTo / setView(animate) は時間と曲線が固定なので、自前で毎フレーム送る。 */

  const CAM_STEPS = 240;
  // 速度プロファイルを積分して「位置の進み具合」の表にする（0→1）
  const CAM_CURVE = (() => {
    const speed = (t) => {
      const ss = (x) => { x = Math.max(0, Math.min(1, x)); return x * x * (3 - 2 * x); };
      const depart = 1.25 * Math.exp(-Math.pow((t - 0.05) / 0.20, 2));  // 出発の勢い
      const travel = 0.14 * Math.exp(-Math.pow((t - 0.50) / 0.27, 2));  // 巡航（ゆっくり）
      const arrive = 1.00 * Math.exp(-Math.pow((t - 0.86) / 0.17, 2));  // 寄せ始めの加速
      const land = 1 - 0.80 * ss((t - 0.87) / 0.13);                    // 着地の減速
      return (0.12 + depart + travel + arrive) * land + 0.02;
    };
    const out = [0];
    for (let i = 1; i <= CAM_STEPS; i++) {
      out.push(out[i - 1] + speed((i - 0.5) / CAM_STEPS));
    }
    const total = out[CAM_STEPS];
    return out.map((v) => v / total);
  })();

  const camCurveAt = (t) => CAM_CURVE[Math.max(0, Math.min(CAM_STEPS, Math.round(t * CAM_STEPS)))];

  /* 引いて戻す動きの進み具合。0→1 を速く出てゆっくり底に着く */
  const dipCurve = (u) => 1 - Math.pow(1 - Math.max(0, Math.min(1, u)), 1.8);

  /* 移動にかける時間。遠いほど長くとるが、待たせすぎない範囲に収める */
  function travelDuration(distKm, zoomDrop) {
    const base = 0.75 + Math.min(0.85, distKm / 16000) + Math.max(0, zoomDrop) * 0.10;
    return Math.min(1.7, Math.max(0.8, base));
  }

  let camToken = 0;
  let camPending = null;
  // 産地を選んだときの到着倍率（どの記録を選んでも同じ距離感で見えるように固定）
  const ANCHOR_ZOOM = 6;

  /* 左の一覧・右の詳細に隠れない領域を返す */
  function mapPadding() {
    const pw = pageWidth() + 24;
    const detail = $('#detail');
    const dw = (!view.selectedId || !detail || detail.hidden) ? 24 : detail.getBoundingClientRect().width + 48;
    return { left: pw, top: 56, right: dw, bottom: 72 };
  }

  /* 隠れた部分を除いた、実際に目に見えている範囲 */
  function visibleBounds() {
    const p = mapPadding();
    const size = map.getSize();
    const nw = map.containerPointToLatLng([p.left, p.top]);
    const se = map.containerPointToLatLng([size.x - p.right, size.y - p.bottom]);
    return L.latLngBounds(nw, se);
  }

  /* 指定した地点が「見えている領域の中央」に来るような地図の中心を返す */
  function padCenterFor(latlng, zoom) {
    const p = mapPadding();
    const offX = (p.left - p.right) / 2;
    const offY = (p.top - p.bottom) / 2;
    const projected = map.project(L.latLng(latlng), zoom).subtract([offX, offY]);
    return map.unproject(projected, zoom);
  }

  function camCancelPending() {
    if (!camPending) return;
    (camPending.timers || []).forEach((t) => clearTimeout(t));
    if (camPending.raf) cancelAnimationFrame(camPending.raf);
    camPending = null;
  }

  function camPendingAbort() {
    camToken++;
    camCancelPending();
  }

  /* 地名の出入りを司る。
     拡大率が動いている間、文字の見かけの大きさを一定に保つ（地図と一緒に潰れないように）。
     縮小していくと文字同士が重なるので、倍率が離れるほど薄くして視界を確保する。 */
  let zoomingFlag = null;
  function setZooming(on) {
    if (zoomingFlag === on) return;
    zoomingFlag = on;
    document.body.classList.toggle('is-zooming', !!on);
  }

  let labelScaleRaf = null;
  let labelBaseZoom = 0;
  function applyLabelScale(currentZoom) {
    labelBaseZoom = currentZoom;
    if (labelScaleRaf) return;
    labelScaleRaf = requestAnimationFrame(() => {
      labelScaleRaf = null;
      const els = document.querySelectorAll('.jp-label[data-base-zoom]');
      els.forEach((el) => {
        const base = parseFloat(el.dataset.baseZoom);
        if (!isFinite(base) || !base) return;
        const ratio = Math.pow(2, labelBaseZoom - base);   // 地図が何倍に拡大されているか
        // 地図が縮小されると ratio < 1。文字はその逆数で拡大して見かけを一定に保つ。
        let inv = 1 / ratio;
        // 縮小して文字が密集する局面では、少しだけ小さくして重なりを減らす
        if (inv > 1) inv = 1 + (inv - 1) * 0.72;
        el.style.setProperty('--inv-scale', inv.toFixed(3));
      });
    });
  }

  /* 止まったら、描き直したラベルの倍率を基準に戻す（拡大率 1 に） */
  function resetLabelScale() {
    labelBaseZoom = map ? map.getZoom() : 0;
    document.querySelectorAll('.jp-label[data-base-zoom]').forEach((el) => {
      el.dataset.baseZoom = String(labelBaseZoom);
      el.style.setProperty('--inv-scale', '1');
    });
  }

  // 倍率が少しでも動いたら追従。止まったら元の大きさに戻す
  let zoomingOffTimer = null;
  function noteZoomDelta(prevZoom, nextZoom) {
    if (Math.abs(nextZoom - prevZoom) < 0.002) return;
    setZooming(true);
    applyLabelScale(nextZoom);
    clearTimeout(zoomingOffTimer);
    zoomingOffTimer = setTimeout(() => {
      setZooming(false);
      resetLabelScale();
    }, 180);
  }

  /* カメラを目的地へ運ぶ。
     dipZoom を渡すと「その倍率まで引いてから寄る」軌道になる。 */
  function cameraTo(destLatLng, endZoom, opts) {
    opts = opts || {};
    if (!map || !map._loaded) return;
    const token = ++camToken;
    const from = { center: map.getCenter(), zoom: map.getZoom() };
    const toCenter = padCenterFor(destLatLng, endZoom);
    const dipZoom = opts.dipZoom == null ? null : opts.dipZoom;
    const duration = opts.duration == null ? 1.35 : opts.duration;

    // 目的地と出発点を最終倍率の投影座標で持っておく（毎フレームの再投影を避ける）
    const A = map.project(from.center, endZoom);
    const B = map.project(toCenter, endZoom);

    const t0 = performance.now();
    const D = Math.max(240, duration * 1000);

    map._moveStart(true, false);

    function zoomAt(t) {
      if (dipZoom == null) return from.zoom + (endZoom - from.zoom) * camCurveAt(t);
      if (t < 0.5) return from.zoom + (dipZoom - from.zoom) * dipCurve(t / 0.5);   // 引く
      return dipZoom + (endZoom - dipZoom) * dipCurve((t - 0.5) / 0.5);            // 寄る
    }

    let lastZoom = from.zoom;

    function step(now) {
      if (token !== camToken) return;
      // 経過時間で進める（ディスプレイのリフレッシュ率に依存させない）
      const t = Math.min(1, (now - t0) / D);

      // 位置はモーメンタム曲線、拡大率は引いて戻す曲線で別々に進める
      const k = camCurveAt(t);
      const z = zoomAt(t);
      const p = A.add(B.subtract(A).multiplyBy(k));
      noteZoomDelta(lastZoom, z);
      lastZoom = z;
      map._move(map.unproject(p, endZoom), z, { pinch: true, round: false }, false);
      if (labelPlacer) labelPlacer();

      if (t < 1) {
        camPending = { raf: requestAnimationFrame(step) };
        return;
      }
      // 着地：整数倍率でぴたりと止める
      map._move(toCenter, endZoom, { pinch: true, round: false }, false);
      map._moveEnd(true);
      camPending = null;
    }

    camPending = { raf: requestAnimationFrame(step) };
  }

  function flyToEntry(e) {
    if (!e || !map || e.lat == null) return;
    const dest = L.latLng(e.lat, e.lon);
    const z = map.getZoom();
    const endZoom = ANCHOR_ZOOM;
    camCancelPending();

    // 引いた状態で中断されていたら、そこから寄るだけにする
    if (camPending && camPending.dipped && z < endZoom - 0.3) {
      cameraTo(dest, endZoom, { duration: 0.85 });
      return;
    }

    /* 世界全体が見えている → そのまま寄る */
    if (z <= 3.2) {
      cameraTo(dest, endZoom, { duration: 0.95 });
      return;
    }

    /* 目的地がすでに画面内 → 拡大率を変えずに移す（ケニア↔エチオピア程度） */
    if (visibleBounds().contains(dest)) {
      cameraTo(dest, z, { duration: 0.85 });
      return;
    }

    /* 遠い移動 → 両方が入る倍率まで引いてから寄る */
    const origin = visibleBounds().getCenter();
    const both = L.latLngBounds(origin, dest);
    const p = mapPadding();
    const padPt = L.point(p.left + p.right + 40, p.top + p.bottom + 40);
    let fitZ = map.getBoundsZoom(both, false, padPt);
    if (!isFinite(fitZ)) fitZ = 2;
    fitZ = Math.max(1, Math.min(fitZ, z - 0.6));
    if (fitZ >= endZoom - 0.1) fitZ = Math.max(1, endZoom - 2.2);

    // 寄せ先と引いた倍率のタイルを先に読む（白抜け防止）
    prefetch(L.latLngBounds(dest, dest).pad(1.1), endZoom, 1);
    prefetch(L.latLngBounds(both.getCenter(), both.getCenter()).pad(1.2), fitZ, 1);

    // 距離と倍率差から所要時間を決める（遠いほど長く、上限あり）
    const km = L.latLng(origin).distanceTo(dest) / 1000;
    const dur = travelDuration(km, z - fitZ);

    cameraTo(dest, endZoom, { dipZoom: fitZ, duration: dur });
    if (camPending) camPending.dipped = true;
  }

  /* ---------------- 統計 ---------------- */
  function renderStats() {
    const origins = new Set(state.entries.map((e) => e.originName).filter(Boolean));
    const roasters = new Set(state.entries.map((e) => e.roaster).filter(Boolean));
    const avg = state.entries.length ? state.entries.reduce((s, e) => s + (e.rating || 0), 0) / state.entries.length : 0;
    $('#statOrigins').textContent = origins.size;
    $('#statRoasters').textContent = roasters.size;
    $('#statAvg').textContent = state.entries.length ? avg.toFixed(1) : '–';
    // 記録が無いときに 0 を並べても意味がないので、まとめて隠す
    const fig = document.querySelector('.figures');
    if (fig) fig.hidden = state.entries.length === 0;
  }

  function renderFilters() {
    const ps = $('#filterProcess');
    if (ps && ps.options.length <= 1) {
      G.processes.forEach((p) => { const o = document.createElement('option'); o.value = p.id; o.textContent = '精製：' + p.name; ps.appendChild(o); });
    }
    const rs = $('#filterRoast');
    if (rs && rs.options.length <= 1) {
      G.roasts.forEach((r) => { const o = document.createElement('option'); o.value = r.id; o.textContent = '焙煎：' + r.name; rs.appendChild(o); });
    }
  }

  function render() {
    renderFilters();
    renderList();
    renderRank();
    renderGroups();
    renderOrigins();
    renderStats();
    renderDetail();
    renderPoints();
    positionLegend();
    if ($('#search').value !== view.search) $('#search').value = view.search;
  }

  /* ============================================================
     フォーム
     ============================================================ */
  let photosDraft = [];
  let editingId = null;
  let pickMode = false;
  let pickDraft = null;
  let pickEditingId = null;
  let pendingOriginDraft = null;
  let tasteTouched = {};
  let lastFocus = null;

  function openEntryForm(entry, draft) {
    editingId = entry ? entry.id : (draft && draft.__editingId) || null;
    const d = draft || entry || {};
    photosDraft = (d.photos || []).slice();
    const isEdit = !!editingId;
    const origin = originById(d.originId);
    const selOrigin = d.originId || '';
    const selOriginLabel = origin ? origin.name : (d.originName || '');

    const roasterList = Array.from(new Set(state.entries.map((e) => e.roaster).filter(Boolean)));
    const farmList = Array.from(new Set(state.entries.map((e) => e.farm).filter(Boolean)));
    const grinderList = Array.from(new Set(state.entries.map((e) => e.brew && e.brew.grinder).filter(Boolean)));

    const body =
      '<form class="form" id="entryForm" novalidate>' +
        '<div class="field span2">' +
          '<label for="f_origin">産地 <span class="req">必須</span></label>' +
          '<div class="combo" id="originCombo">' +
            '<input id="f_origin_search" type="text" role="combobox" aria-required="true" aria-expanded="false" aria-autocomplete="list" aria-controls="originList" aria-haspopup="listbox" autocomplete="off" placeholder="産地を検索（例　イルガ、ウイラ、ケニア）" value="' + esc(selOriginLabel) + '">' +
            '<input type="hidden" id="f_origin" value="' + esc(selOrigin) + '">' +
            '<div class="combo-pop" id="originList" role="listbox" hidden></div>' +
          '</div>' +
          '<p class="fine" id="hintOrigin">' + (origin ? '代表点 ' + origin.lat.toFixed(2) + ', ' + origin.lon.toFixed(2) + '　標高の目安 ' + esc(origin.alt || '—') : '国名・地域名の一部で絞り込めます') + '</p>' +
          '<p class="field-error" id="errOrigin" hidden></p>' +
          '<button class="link-btn" id="f_addOrigin" type="button" style="align-self:flex-start">一覧にない産地を追加</button>' +
        '</div>' +

        '<div class="field">' +
          '<label for="f_date">飲んだ日</label>' +
          '<input id="f_date" type="date" value="' + esc(d.drankOn || today()) + '">' +
        '</div>' +

        '<div class="field">' +
          '<label for="f_farm">農園・マイクロロット</label>' +
          '<input id="f_farm" list="dl_farm" placeholder="コチャレ" value="' + esc(d.farm || '') + '">' +
          '<datalist id="dl_farm">' + farmList.map((f) => '<option value="' + esc(f) + '">').join('') + '</datalist>' +
        '</div>' +

        '<div class="field span2">' +
          '<label for="f_roaster">焙煎所</label>' +
          '<input id="f_roaster" list="dl_roaster" placeholder="丸山珈琲" value="' + esc(d.roaster || '') + '">' +
          '<datalist id="dl_roaster">' + roasterList.map((f) => '<option value="' + esc(f) + '">').join('') + '</datalist>' +
        '</div>' +

        '<div class="field">' +
          '<label for="f_process">精製方法</label>' +
          '<select id="f_process">' + G.processes.map((p) =>
            '<option value="' + p.id + '"' + (p.id === (d.process || 'washed') ? ' selected' : '') + '>' + esc(p.name) + '</option>').join('') + '</select>' +
          '<p class="fine" id="hintProcess"></p>' +
        '</div>' +

        '<div class="field">' +
          '<label for="f_roast">焙煎度</label>' +
          '<select id="f_roast">' + G.roasts.map((r) =>
            '<option value="' + r.id + '"' + (r.id === (d.roast || 'mid-light') ? ' selected' : '') + '>' + esc(r.name) + '</option>').join('') + '</select>' +
        '</div>' +

        '<div class="field">' +
          '<label for="f_varietal">品種</label>' +
          '<input id="f_varietal" placeholder="ゲイシャ、SL28" value="' + esc(d.varietal || '') + '">' +
        '</div>' +

        '<div class="field">' +
          '<label for="f_elev">標高（m）</label>' +
          '<input id="f_elev" type="number" min="0" max="4000" step="10" value="' + esc(d.elevation != null ? d.elevation : (origin ? origin.elev : '')) + '">' +
        '</div>' +

        '<div class="field span2 place-row">' +
          '<div class="place-line">' +
            '<span class="fine" id="hintPlace">' + (d.lat != null ? '位置 ' + d.lat.toFixed(3) + ', ' + d.lon.toFixed(3) : '位置は産地の代表点を使います') + '</span>' +
            '<button class="link-btn" id="f_pick" type="button">地図から選ぶ</button>' +
          '</div>' +
          '<p class="fine" id="errPlace" hidden style="color:#A33B2B"></p>' +
          '<input type="hidden" id="f_lat" value="' + (d.lat != null ? d.lat : '') + '">' +
          '<input type="hidden" id="f_lon" value="' + (d.lon != null ? d.lon : '') + '">' +
        '</div>' +

        '<div class="rating span2">' +
          '<div class="rating-head">' +
            '<label class="rating-label" for="f_rating">総合評価</label>' +
            '<span class="rating-value" id="f_rv">' + (d.rating || 6) + '</span>' +
            '<span class="rating-of">/ 10</span>' +
            '<span class="rating-word" id="f_rw">' + esc(ratingWord(d.rating || 6)) + '</span>' +
          '</div>' +
          '<input type="range" id="f_rating" min="1" max="10" step="1" value="' + (d.rating || 6) + '">' +
          '<div class="rating-ends"><span>合わなかった</span><span>生涯の一杯</span></div>' +
        '</div>' +

        '<div class="acc span2" data-acc="taste">' +
          '<button class="acc-head" type="button" data-acc-toggle="taste" aria-expanded="' + ((d.taste && Object.keys(d.taste).length) ? 'true' : 'false') + '">' +
            '<span class="acc-title">味の内訳</span>' +
            '<span class="acc-state" data-acc-state="taste">' + ((d.taste && Object.keys(d.taste).length) ? Object.keys(d.taste).length + '項目を記録' : '6項目・任意') + '</span>' +
            '<span class="acc-caret" aria-hidden="true"></span>' +
          '</button>' +
          '<div class="acc-body" data-acc-body="taste"' + ((d.taste && Object.keys(d.taste).length) ? '' : ' hidden') + '>' +
            G.tastes.map((t) => {
              const v = (d.taste && d.taste[t.id]) != null ? d.taste[t.id] : null;
              const shown = v == null ? 5 : v;
              return '<div class="taste-row' + (v != null ? ' is-set' : '') + '" data-taste="' + t.id + '">' +
                '<div class="taste-label"><span class="tn">' + esc(t.name) + '</span>' +
                  '<span class="th">' + esc(t.hint) + '</span></div>' +
                '<div class="taste-ctl">' +
                  '<span class="te lo">' + esc(t.lo) + '</span>' +
                  '<input type="range" min="1" max="9" step="1" value="' + shown + '" data-taste-input="' + t.id + '" aria-label="' + esc(t.name) + '">' +
                  '<span class="te hi">' + esc(t.hi) + '</span>' +
                  '<button class="taste-clear" type="button" data-taste-clear="' + t.id + '" aria-label="' + esc(t.name) + 'を未入力に戻す"' + (v == null ? ' hidden' : '') + '>×</button>' +
                '</div>' +
              '</div>';
            }).join('') +
            '<p class="fine acc-note">さわった項目だけ記録されます。スライダーをダブルクリックすると未入力に戻ります。</p>' +
          '</div>' +
        '</div>' +

        '<div class="acc span2" data-acc="brew">' +
          '<button class="acc-head" type="button" data-acc-toggle="brew" aria-expanded="' + (d.brew ? 'true' : 'false') + '">' +
            '<span class="acc-title">淹れた条件</span>' +
            '<span class="acc-state" data-acc-state="brew">' + (d.brew ? '記録済み' : '任意') + '</span>' +
            '<span class="acc-caret" aria-hidden="true"></span>' +
          '</button>' +
          '<div class="acc-body" data-acc-body="brew"' + (d.brew ? '' : ' hidden') + '>' +
          '<div class="form brew-grid">' +
            '<div class="field">' +
              '<label for="f_method">淹れ方</label>' +
              '<select id="f_method"><option value="">—</option>' +
                G.methods.map((m) => '<option value="' + m.id + '"' + (m.id === (d.brew && d.brew.method) ? ' selected' : '') + '>' + esc(m.name) + '</option>').join('') +
              '</select>' +
            '</div>' +
            '<div class="field">' +
              '<label for="f_grinder">グラインダー</label>' +
              '<input id="f_grinder" list="dl_grinder" placeholder="C40" value="' + esc((d.brew && d.brew.grinder) || '') + '">' +
              '<datalist id="dl_grinder">' + grinderList.map((g) => '<option value="' + esc(g) + '">').join('') + '</datalist>' +
            '</div>' +
            '<div class="field brew-f" data-f="dose">' +
              '<label for="f_dose">粉の量（g）</label>' +
              '<input id="f_dose" type="number" min="0" max="100" step="0.1" inputmode="decimal" placeholder="15" value="' + esc((d.brew && d.brew.dose) != null ? d.brew.dose : '') + '">' +
            '</div>' +
            '<div class="field brew-f" data-f="water">' +
              '<label for="f_water">湯量（g）</label>' +
              '<input id="f_water" type="number" min="0" max="2000" step="1" inputmode="numeric" placeholder="250" value="' + esc((d.brew && d.brew.water) != null ? d.brew.water : '') + '">' +
            '</div>' +
            '<div class="field brew-f" data-f="yield">' +
              '<label for="f_yield">抽出量（g）</label>' +
              '<input id="f_yield" type="number" min="0" max="200" step="0.1" inputmode="decimal" placeholder="36" value="' + esc((d.brew && d.brew.yield) != null ? d.brew.yield : '') + '">' +
            '</div>' +
            '<div class="field brew-f" data-f="temp">' +
              '<label for="f_temp">湯温（℃）</label>' +
              '<input id="f_temp" type="number" min="0" max="100" step="1" inputmode="numeric" placeholder="92" value="' + esc((d.brew && d.brew.temp) != null ? d.brew.temp : '') + '">' +
            '</div>' +
            '<div class="field brew-f" data-f="grind">' +
              '<label for="f_grind">挽き目</label>' +
              '<select id="f_grind"><option value="">—</option>' +
                G.grinds.map((g) => '<option value="' + g.id + '"' + (g.id === (d.brew && d.brew.grind) ? ' selected' : '') + '>' + esc(g.name) + '</option>').join('') +
              '</select>' +
            '</div>' +
            '<div class="field brew-f" data-f="time">' +
              '<label>抽出時間</label>' +
              '<div class="time-pair">' +
                '<input id="f_timeM" type="number" min="0" max="30" step="1" inputmode="numeric" placeholder="2" aria-label="分" value="' + esc(d.brew && d.brew.timeSec != null ? Math.floor(d.brew.timeSec / 60) : '') + '">' +
                '<span class="fine">分</span>' +
                '<input id="f_timeS" type="number" min="0" max="59" step="1" inputmode="numeric" placeholder="30" aria-label="秒" value="' + esc(d.brew && d.brew.timeSec != null ? d.brew.timeSec % 60 : '') + '">' +
                '<span class="fine">秒</span>' +
              '</div>' +
            '</div>' +
            '<div class="field brew-f" data-f="ratio">' +
              '<label>比率</label>' +
              '<p class="ratio-out" id="f_ratio">' + (d.brew && d.brew.ratio ? '1:' + d.brew.ratio : '自動で出ます') + '</p>' +
            '</div>' +
          '</div>' +
          '</div>' +
        '</div>' +

        '<div class="field span2">' +
          '<label for="f_note">一言メモ</label>' +
          '<textarea id="f_note" maxlength="160" placeholder="ジャスミンみたいな香り。朝にちょうどいい軽さ。">' + esc(d.note || '') + '</textarea>' +
        '</div>' +

        '<div class="photo-field span2" id="photoField">' +
          '<div class="photo-head">' +
            '<span class="photo-label">パッケージの写真</span>' +
            '<span class="fine">最初の1枚が表紙になります</span>' +
          '</div>' +
          '<div class="photo-tray" id="photoTray"></div>' +
        '</div>' +
      '</form>';

    const foot =
      '<span class="spacer"></span>' +
      '<button class="btn-quiet" data-m="cancel" type="button">やめる</button>' +
      '<button class="btn-primary" id="f_save" type="button">' + (isEdit ? '変更を保存' : '記録する') + '</button>';

    openSheet(isEdit ? '記録を編集' : '飲んだコーヒーを記録', body, foot, { wide: true });

    /* --- 写真 --- */
    const fileInput = document.createElement('input');
    fileInput.type = 'file'; fileInput.accept = 'image/*'; fileInput.multiple = true; fileInput.style.display = 'none';
    document.body.appendChild(fileInput);

    function drawTray() {
      const tray = $('#photoTray');
      if (!tray) return;
      tray.innerHTML = photosDraft.map((p, i) =>
        '<div class="photo-slot">' +
          '<img src="' + p + '" alt="写真 ' + (i + 1) + '">' +
          '<span class="ord">' + (i === 0 ? '表紙' : i + 1) + '</span>' +
          '<button class="rm" type="button" data-rm="' + i + '" aria-label="写真' + (i + 1) + 'を削除">×</button>' +
        '</div>').join('') +
        '<button class="photo-add" id="photoAdd" type="button" aria-label="写真を追加">＋</button>';
      $('#photoAdd').onclick = () => fileInput.click();
      $$('#photoTray [data-rm]').forEach((b) => {
        b.onclick = (ev) => { ev.stopPropagation(); photosDraft.splice(+b.dataset.rm, 1); drawTray(); };
      });
    }
    drawTray();

    async function addFiles(files) {
      const imgs = Array.from(files).filter((f) => f.type.indexOf('image/') === 0);
      if (!imgs.length) return;
      const field = $('#photoField');
      if (field) field.style.opacity = '.5';
      for (const f of imgs) {
        try {
          const r = await Store.compress(f, state.settings.photoMax, state.settings.photoQuality);
          photosDraft.push(r.data);
        } catch (err) { toast('この写真は読み込めませんでした', true); }
      }
      if (field) field.style.opacity = '1';
      drawTray();
    }

    fileInput.onchange = () => { addFiles(fileInput.files); fileInput.value = ''; };
    const field = $('#photoField');
    field.addEventListener('dragover', (e) => { e.preventDefault(); field.classList.add('drag'); });
    field.addEventListener('dragleave', () => field.classList.remove('drag'));
    field.addEventListener('drop', (e) => { e.preventDefault(); field.classList.remove('drag'); addFiles(e.dataTransfer.files); });
    const onPaste = (e) => {
      const items = Array.from(e.clipboardData ? e.clipboardData.files : []);
      if (items.length) { e.preventDefault(); addFiles(items); }
    };
    document.addEventListener('paste', onPaste);
    sheetCleanup = () => { document.removeEventListener('paste', onPaste); fileInput.remove(); };

    /* --- 連動 --- */
    $('#f_elev').addEventListener('input', () => hideError('errPlace'));

    const procHint = () => {
      const p = processById($('#f_process').value);
      $('#hintProcess').textContent = p ? p.desc : '';
    };
    $('#f_process').addEventListener('change', procHint); procHint();

    const rv = $('#f_rating');
    rv.addEventListener('input', () => {
      $('#f_rv').textContent = rv.value;
      $('#f_rw').textContent = ratingWord(+rv.value);
    });

    /* --- 折りたたみ（味・淹れ方） --- */
    $$('[data-acc-toggle]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const key = btn.dataset.accToggle;
        const body = document.querySelector('[data-acc-body="' + key + '"]');
        const open = body.hidden;
        body.hidden = !open;
        btn.setAttribute('aria-expanded', open ? 'true' : 'false');
        const wrap = btn.closest('.acc');
        if (wrap) wrap.classList.toggle('is-open', open);
      });
      const body = document.querySelector('[data-acc-body="' + btn.dataset.accToggle + '"]');
      if (body && !body.hidden) btn.closest('.acc').classList.add('is-open');
    });

    /* --- 産地の検索（コンボボックス） --- */
    (function setupOriginCombo() {
      const wrap = document.querySelector('#originCombo');
      if (!wrap) return;
      const input = document.querySelector('#f_origin_search');
      const hidden = document.querySelector('#f_origin');
      const pop = document.querySelector('#originList');
      const hint = document.querySelector('#hintOrigin');
      // モーダルのスクロールで切れないよう body 直下へ移す
      if (pop.parentElement !== document.body) document.body.appendChild(pop);
      let active = -1;
      let items = [];

      const norm = (s) => String(s || '').toLowerCase().replace(/[\s　・\-_ー,、']/g, '');
      // ひらがなをカタカナに寄せる（「けにあ」でも当たるように）
      const kana = (s) => String(s || '').replace(/[\u3041-\u3096]/g, (c) =>
        String.fromCharCode(c.charCodeAt(0) + 0x60));
      const recent = () => {
        try { return JSON.parse(localStorage.getItem('ca.recentOrigins') || '[]'); } catch (e) { return []; }
      };
      const pushRecent = (id) => {
        const list = recent().filter((x) => x !== id);
        list.unshift(id);
        try { localStorage.setItem('ca.recentOrigins', JSON.stringify(list.slice(0, 6))); } catch (e) {}
      };

      function search(q) {
        const nq = norm(kana(q));
        const all = allOrigins();
        if (!nq) {
          const rec = recent().map((id) => all.find((o) => o.id === id)).filter(Boolean);
          const rest = all.slice().sort((a, b) => (b.pop || 0) - (a.pop || 0) || a.name.localeCompare(b.name, 'ja'));
          return { recent: rec, list: rest.filter((o) => rec.indexOf(o) === -1) };
        }
        const scored = [];
        all.forEach((o) => {
          const name = norm(kana(o.name));
          const country = norm(kana(o.country));
          const region = norm(kana(o.region));
          const flavor = norm(kana(o.flavor));
          const alias = norm(o.alias || '');
          let score = -1;
          if (name.startsWith(nq)) score = 100;
          else if (alias && (alias.startsWith(nq) || (' ' + alias).indexOf(' ' + nq) >= 0)) score = 95;
          else if (country.startsWith(nq)) score = 80;
          else if (name.indexOf(nq) >= 0) score = 60;
          else if (alias.indexOf(nq) >= 0) score = 55;
          else if (region.indexOf(nq) >= 0) score = 40;
          else if (country.indexOf(nq) >= 0) score = 30;
          else if (flavor.indexOf(nq) >= 0) score = 10;
          if (score >= 0) scored.push({ o: o, s: score });
        });
        scored.sort((a, b) => b.s - a.s || (b.o.pop || 0) - (a.o.pop || 0) || a.o.name.localeCompare(b.o.name, 'ja'));
        return { recent: [], list: scored.map((x) => x.o) };
      }

      function render(q) {
        const res = search(q);
        const shown = res.list;
        items = [];
        let html = '';
        if (res.recent.length) {
          html += '<div class="cm-group">最近使った産地</div>';
          res.recent.forEach((o) => { html += cmItem(o); items.push(o); });
          html += '<div class="cm-group">すべて</div>';
        }
        if (!shown.length && !res.recent.length) {
          html = '<div class="cm-empty">「' + esc(q) + '」に一致する産地はありません</div>' +
                 '<div class="cm-more">下の「一覧にない産地を追加」から登録できます</div>';
        } else {
          shown.slice(0, 60).forEach((o) => { html += cmItem(o); items.push(o); });
          if (shown.length > 60) html += '<div class="cm-more">ほか ' + (shown.length - 60) + ' 件 — 語を足して絞ってください</div>';
        }
        pop.innerHTML = html;
        active = -1;
        pop.hidden = false;
        placePop();
        input.setAttribute('aria-expanded', 'true');
      }

      function cmItem(o) {
        return '<button type="button" class="cm-item" role="option" aria-selected="false" data-oid="' + esc(o.id) + '">' +
          '<span class="cm-main"><span class="cm-name">' + esc(o.name) + '</span>' +
          '<span class="cm-cty">' + esc(o.alt || '') + '</span></span>' +
          '<span class="cm-sub"><span class="cm-reg">' + esc(o.region) + '</span>' +
          '<span class="cm-sep">·</span>' +
          '<span class="cm-flv">' + esc(o.flavor) + '</span>' +
          (o.alias ? '<span class="cm-alias">' + esc(o.alias.split(' ')[0]) + '</span>' : '') +
          '</span>' +
        '</button>';
      }

      function placePop() {
        const r = input.getBoundingClientRect();
        pop.style.left = Math.round(r.left) + 'px';
        pop.style.width = Math.round(r.width) + 'px';
        const below = window.innerHeight - r.bottom - 12;
        const want = Math.min(280, window.innerHeight * 0.52);
        pop.style.maxHeight = Math.max(96, Math.min(want, below)) + 'px';
        pop.style.top = Math.round(r.bottom + 2) + 'px';
      }

      function close() {
        pop.hidden = true;
        pop.innerHTML = '';
        input.setAttribute('aria-expanded', 'false');
        input.removeAttribute('aria-activedescendant');
        active = -1;
      }

      function choose(o) {
        if (!o) return;
        hidden.value = o.id;
        input.value = o.name;
        hint.textContent = '代表点 ' + o.lat.toFixed(2) + ', ' + o.lon.toFixed(2) + '　標高の目安 ' + (o.alt || '—');
        const latEl = document.querySelector('#f_lat');
        const lonEl = document.querySelector('#f_lon');
        const elevEl = document.querySelector('#f_elev');
        if (latEl) latEl.value = o.lat;
        if (lonEl) lonEl.value = o.lon;
        if (elevEl && !elevEl.value) elevEl.value = o.elev;
        const hp = document.querySelector('#hintPlace');
        if (hp) hp.textContent = o.lat.toFixed(4) + ', ' + o.lon.toFixed(4);
        pushRecent(o.id);
        close();
        const err = document.querySelector('#errOrigin');
        if (err) err.hidden = true;
      }

      function move(delta) {
        if (pop.hidden) { render(input.value); return; }
        if (!items.length) return;
        active = (active + delta + items.length) % items.length;
        Array.from(pop.querySelectorAll('.cm-item')).forEach((el, i) => {
          el.classList.toggle('is-active', i === active);
          el.setAttribute('aria-selected', i === active ? 'true' : 'false');
        });
        const el = pop.querySelectorAll('.cm-item')[active];
        if (el) {
          el.scrollIntoView({ block: 'nearest' });
          input.setAttribute('aria-activedescendant', 'ca-opt-' + active);
          el.id = 'ca-opt-' + active;
        }
      }

      input.addEventListener('focus', () => { input.select(); render(input.value === (originById(hidden.value) || {}).name ? '' : input.value); });
      input.addEventListener('input', () => { hidden.value = ''; render(input.value); });
      input.addEventListener('keydown', (e) => {
        if (e.key === 'ArrowDown') { e.preventDefault(); move(1); }
        else if (e.key === 'ArrowUp') { e.preventDefault(); move(-1); }
        else if (e.key === 'Enter') {
          if (!pop.hidden && items[active >= 0 ? active : 0]) { e.preventDefault(); choose(items[active >= 0 ? active : 0]); }
        } else if (e.key === 'Escape') { close(); }
        else if (e.key === 'Tab') { close(); }
      });
      /* 候補の選択。
         タッチ端末では click しか来ないので、click も受ける。
         同じタップで mousedown と click の両方が来る環境があるため、
         直前に選んだものは無視して二重処理を防ぐ。 */
      let lastPick = 0;
      const pickFrom = (e) => {
        const btn = e.target.closest && e.target.closest('[data-oid]');
        if (!btn) return false;
        const now = Date.now();
        if (now - lastPick < 350) return true;   // 二度目は捨てる
        lastPick = now;
        e.preventDefault();
        const o = originById(btn.dataset.oid);
        if (o) choose(o);
        return true;
      };
      pop.addEventListener('mousedown', pickFrom);
      pop.addEventListener('click', pickFrom);
      pop.addEventListener('touchstart', pickFrom, { passive: false });
      input.addEventListener('blur', () => { setTimeout(close, 140); });
      const onScroll = () => { if (!pop.hidden) placePop(); };
      const sheetBody = document.querySelector('.sheet-body');
      if (sheetBody) sheetBody.addEventListener('scroll', onScroll, { passive: true });
      window.addEventListener('resize', onScroll);
      const _prevCleanup = sheetCleanup;
      sheetCleanup = () => { if (_prevCleanup) _prevCleanup(); pop.remove(); };
    })();

    /* --- 味の内訳：さわった項目だけ記録 --- */
    tasteTouched = {};
    const tasteDraft = d.taste || {};
    G.tastes.forEach((t) => {
      if (tasteDraft[t.id] != null) tasteTouched[t.id] = true;
    });
    $$('[data-taste-input]').forEach((sl) => {
      const id = sl.dataset.tasteInput;
      sl.addEventListener('input', () => {
        tasteTouched[id] = true;
        const row = sl.closest('.taste-row');
        row.classList.add('is-set');
        const clr = row.querySelector('[data-taste-clear]');
        if (clr) clr.hidden = false;
      });
      // ダブルクリックで未入力に戻せる
      sl.addEventListener('dblclick', () => resetTaste(id));
    });
    function resetTaste(id) {
      delete tasteTouched[id];
      const row = document.querySelector('.taste-row[data-taste="' + id + '"]');
      if (!row) return;
      row.classList.remove('is-set');
      row.querySelector('[data-taste-input]').value = 5;
      const clr = row.querySelector('[data-taste-clear]');
      if (clr) clr.hidden = true;
    }
    $$('[data-taste-clear]').forEach((b) => {
      b.addEventListener('click', () => resetTaste(b.dataset.tasteClear));
    });

    /* --- 淹れた条件 --- */
    function methodFields() {
      const m = G.methods.find((x) => x.id === $('#f_method').value);
      return m ? m.fields : null;
    }
    function syncBrewFields() {
      const f = methodFields();
      $$('.brew-f').forEach((el) => {
        const key = el.dataset.f;
        // 方法未選択なら比率以外は隠さない（自由に書ける）
        const show = !f || f.indexOf(key) >= 0;
        el.hidden = !show;
      });
      updateRatio();
    }
    function updateRatio() {
      const dose = num($('#f_dose') ? $('#f_dose').value : null);
      const out = num($('#f_water') ? $('#f_water').value : null) || num($('#f_yield') ? $('#f_yield').value : null);
      const el = $('#f_ratio');
      if (!el) return;
      if (dose && out && dose > 0) {
        el.textContent = '1:' + (out / dose).toFixed(1);
        el.classList.add('is-calc');
      } else {
        el.textContent = '粉と湯量から自動で出ます';
        el.classList.remove('is-calc');
      }
    }
    $('#f_method').addEventListener('change', syncBrewFields);
    ['#f_dose', '#f_water', '#f_yield'].forEach((sel) => {
      const el = $(sel);
      if (el) el.addEventListener('input', updateRatio);
    });
    syncBrewFields();

    $('#f_pick').onclick = () => {
      const d2 = readForm();
      d2.photos = photosDraft.slice();
      d2.__editingId = editingId;
      pickDraft = d2;
      pickEditingId = editingId;
      closeSheet();
      startPick();
    };

    $('#f_addOrigin').onclick = () => {
      const d2 = readForm();
      d2.photos = photosDraft.slice();
      d2.originId = ''; d2.originName = ''; d2.country = ''; d2.region = '';
      d2.__editingId = editingId;
      closeSheet();
      openOriginForm(d2);
    };

    $('#f_save').onclick = () => {
      const data = readForm();
      let bad = false;
      if (!data.originId) { showError('errOrigin', '産地を選んでください'); bad = true; }
      if (data.lat == null || data.lon == null) {
        showError('errPlace', '位置が入っていません。「地図から選ぶ」で指定できます');
        bad = true;
      }
      if (bad) { const el = $('.fld [id^=err]:not([hidden])'); if (el) el.scrollIntoView({ block: 'center' }); return; }

      data.photos = photosDraft.slice();
      data.mainPhoto = 0;

      if (isEdit) {
        const idx = state.entries.findIndex((x) => x.id === editingId);
        if (idx >= 0) {
          const old = state.entries[idx];
          state.entries[idx] = Object.assign({}, old, data, { id: old.id, updatedAt: Date.now(), sample: false });
        }
        view.selectedId = editingId;
        closeSheet();
        persist();
        toast('変更を保存しました');
      } else {
        const e = Object.assign({ id: uid(), createdAt: Date.now(), updatedAt: Date.now() }, data);
        state.entries.unshift(e);
        view.selectedId = e.id;
        closeSheet();
        persist();
        toast('記録しました');
        setTimeout(() => flyToEntry(e), 120);
      }
    };

    setTimeout(() => { const o = $('#f_origin'); if (o) o.focus(); }, 40);
  }

  function showError(id, msg) {
    const el = $('#' + id);
    if (!el) return;
    el.textContent = msg; el.hidden = false;
    el.className = 'field-error';
    el.setAttribute('role', 'alert');
    // 対応する入力欄に「不正」を知らせ、読み上げでも関係を伝える
    const field = el.closest('.field');
    if (field) {
      field.classList.add('is-invalid');
      const ctl = field.querySelector('input,select,textarea');
      if (ctl) {
        ctl.setAttribute('aria-invalid', 'true');
        if (id) ctl.setAttribute('aria-describedby', id);
        ctl.focus({ preventScroll: false });
      }
    }
  }
  function hideError(id) {
    const el = $('#' + id);
    if (el) {
      el.hidden = true; el.textContent = '';
      const field = el.closest('.field');
      if (field) {
        field.classList.remove('is-invalid');
        const ctl = field.querySelector('input,select,textarea');
        if (ctl) {
          ctl.removeAttribute('aria-invalid');
          ctl.removeAttribute('aria-describedby');
        }
      }
    }
  }

  function readForm() {
    const originId = $('#f_origin').value;
    const o = originById(originId);

    // 味の内訳：さわった項目だけを 1..9 で
    const taste = {};
    G.tastes.forEach((t) => {
      if (!tasteTouched[t.id]) return;
      const el = document.querySelector('[data-taste-input="' + t.id + '"]');
      if (el) taste[t.id] = clamp(parseInt(el.value, 10) || 5, 1, 9);
    });

    // 淹れた条件：1つでも入っていれば保存
    const method = $('#f_method').value;
    const dose = num($('#f_dose').value);
    const water = num($('#f_water').value);
    const yieldW = num($('#f_yield') ? $('#f_yield').value : null);
    const temp = num($('#f_temp') ? $('#f_temp').value : null);
    const grind = $('#f_grind') ? $('#f_grind').value : '';
    const grinder = $('#f_grinder') ? $('#f_grinder').value.trim() : '';
    const tm = num($('#f_timeM') ? $('#f_timeM').value : null);
    const ts = num($('#f_timeS') ? $('#f_timeS').value : null);
    const timeSec = (tm != null || ts != null) ? Math.round((tm || 0) * 60 + (ts || 0)) : null;
    const brewOut = water != null ? water : yieldW;
    const ratio = (dose && brewOut && dose > 0) ? Math.round((brewOut / dose) * 10) / 10 : null;

    let brew = null;
    if (method || grinder || dose != null || water != null || yieldW != null || temp != null || grind || timeSec != null) {
      brew = { method: method || '', grinder, dose, water, yield: yieldW, temp, grind, timeSec, ratio };
    }

    return {
      originId: originId,
      originName: o ? o.name : '',
      country: o ? o.country : '',
      region: o ? o.region : '',
      farm: $('#f_farm').value.trim(),
      roaster: $('#f_roaster').value.trim(),
      process: $('#f_process').value,
      roast: $('#f_roast').value,
      varietal: $('#f_varietal').value.trim(),
      drankOn: $('#f_date').value || today(),
      elevation: num($('#f_elev').value) != null ? Math.round(num($('#f_elev').value)) : (o ? o.elev : null),
      lat: num($('#f_lat').value),
      lon: num($('#f_lon').value),
      rating: clamp(parseInt($('#f_rating').value, 10) || 6, 1, 10),
      note: $('#f_note').value.trim(),
      taste: taste,
      brew: brew
    };
  }

  /* ---------------- 位置指定 ---------------- */
  function startPick() {
    pickMode = true;
    document.body.classList.add('is-picking');
    const bar = document.createElement('div');
    bar.className = 'pick-bar';
    bar.id = 'pickBar';
    bar.innerHTML = '<span>地図をクリックして位置を指定します</span><button class="link-btn" id="pickCancel" type="button">やめる</button>';
    document.body.appendChild(bar);
    $('#pickCancel').onclick = () => {
      stopPick();
      const editing = pickEditingId ? state.entries.find((x) => x.id === pickEditingId) : null;
      openEntryForm(editing, pickDraft);
    };
  }
  function stopPick() {
    pickMode = false;
    document.body.classList.remove('is-picking');
    const b = $('#pickBar');
    if (b) b.remove();
  }

  /* ---------------- 産地の追加 ---------------- */
  function openOriginForm(returnDraft) {
    pendingOriginDraft = returnDraft || null;
    const countries = Object.keys(G.countries).filter((c) => c !== 'その他');
    const body =
      '<form class="form" id="originForm" novalidate>' +
        '<div class="field span2"><label for="o_name">産地名 <span class="req">必須</span></label>' +
          '<input id="o_name" placeholder="例　エチオピア リム、グアテマラ アカテナンゴ">' +
          '<p class="fine">国名から書き始めると、分類したときに見やすくなります</p>' +
          '<p class="fine" id="errName" hidden style="color:#A33B2B"></p></div>' +
        '<div class="field"><label for="o_country">国 <span class="req">必須</span></label>' +
          '<input id="o_country" list="dl_country" placeholder="例　エチオピア">' +
          '<datalist id="dl_country">' + countries.map((c) => '<option value="' + esc(c) + '">').join('') + '</datalist></div>' +
        '<div class="field"><label for="o_region">地域</label><input id="o_region" placeholder="例　リム地区"></div>' +
        '<div class="field"><label for="o_lat">緯度 <span class="req">必須</span></label><input id="o_lat" type="number" step="0.00001" placeholder="9.02"></div>' +
        '<div class="field"><label for="o_lon">経度 <span class="req">必須</span></label><input id="o_lon" type="number" step="0.00001" placeholder="38.75"></div>' +
        '<div class="field"><label for="o_elev">代表標高（m）</label><input id="o_elev" type="number" min="0" max="4000" step="10" value="1500"></div>' +
        '<div class="field"><label for="o_alt">標高の範囲</label><input id="o_alt" placeholder="例　1,700–2,100m"></div>' +
        '<div class="field span2"><p class="fine" style="margin-top:4px">座標が分からないときは、いったん閉じて記録フォームの「地図から選ぶ」で地点を決め、その数値をここに入れてください。</p>' +
          '<p class="fine" id="errCoord" hidden style="color:#A33B2B"></p></div>' +
      '</form>';

    openSheet('産地を追加', body,
      '<span class="spacer"></span><button class="btn-quiet" data-m="cancel" type="button">やめる</button>' +
      '<button class="btn-primary" id="o_save" type="button">追加する</button>',
      { onClose: () => {
          const d = pendingOriginDraft; pendingOriginDraft = null;
          if (d) openEntryForm(d.__editingId ? state.entries.find((x) => x.id === d.__editingId) : null, d);
        } });

    $('#o_save').onclick = () => {
      const name = $('#o_name').value.trim();
      const country = $('#o_country').value.trim();
      const lat = num($('#o_lat').value), lon = num($('#o_lon').value);
      let bad = false;
      if (!name) { showError('errName', '産地名を入れてください'); bad = true; }
      if (!country) { toast('国を入れてください', true); bad = true; }
      if (lat == null || lon == null) { showError('errCoord', '緯度と経度を入れてください'); bad = true; }
      if (bad) return;

      const o = {
        id: 'custom-' + uid(), name, country,
        region: $('#o_region').value.trim(),
        lat, lon,
        elev: num($('#o_elev').value) != null ? Math.round(num($('#o_elev').value)) : 1500,
        alt: $('#o_alt').value.trim(), flavor: '', custom: true
      };
      state.customOrigins = (state.customOrigins || []).concat([o]);
      const d = Object.assign({}, pendingOriginDraft || {}, {
        originId: o.id, lat: o.lat, lon: o.lon, elevation: o.elev,
        __editingId: (pendingOriginDraft || {}).__editingId || null
      });
      pendingOriginDraft = null;
      closeSheet();
      persist({ render: false });
      toast('産地「' + name + '」を追加しました');
      openEntryForm(d.__editingId ? state.entries.find((x) => x.id === d.__editingId) : null, d);
    };
  }

  /* ============================================================
     モーダル
     ============================================================ */
  let sheetCleanup = null;
  let sheetOnClose = null;

  function openSheet(title, bodyHTML, footHTML, opts) {
    opts = opts || {};
    lastFocus = document.activeElement;
    const root = $('#modalRoot');
    $('#modalTitle').textContent = title;
    $('#modalBody').innerHTML = bodyHTML;
    $('#modalFoot').innerHTML = footHTML || '';
    const sheet = root.querySelector('.sheet');
    sheet.className = 'sheet' + (opts.wide ? ' is-wide' : ' is-narrow');
    root.hidden = false;
    $('#modalBody').scrollTop = 0;
    sheetOnClose = opts.onClose || null;

    $$('#modalFoot [data-m]').forEach((b) => {
      b.onclick = () => { if (b.dataset.m === 'cancel') closeSheet(); };
    });
    setTimeout(() => {
      const first = $$('#modalBody input:not([type=hidden]), #modalBody select, #modalBody textarea').find((el) => !el.disabled);
      if (first) first.focus();
    }, 40);
  }

  function closeSheet() {
    const root = $('#modalRoot');
    if (root.hidden) return;
    root.hidden = true;
    $('#modalBody').innerHTML = '';
    $('#modalFoot').innerHTML = '';
    if (sheetCleanup) { try { sheetCleanup(); } catch (e) {} sheetCleanup = null; }
    if (lastFocus && lastFocus.focus) { try { lastFocus.focus(); } catch (e) {} lastFocus = null; }
    if (sheetOnClose) { const f = sheetOnClose; sheetOnClose = null; f(); }
  }

  function confirmSheet(title, message, okLabel) {
    return new Promise((res) => {
      let done = false;
      openSheet(title,
        '<p class="prose">' + esc(message) + '</p>',
        '<span class="spacer"></span><button class="btn-quiet" data-m="cancel" type="button">やめる</button>' +
        '<button class="btn-primary" id="cfOk" type="button" style="background:#8E2F22">' + esc(okLabel || '実行する') + '</button>',
        { onClose: () => { if (!done) res(false); } });
      $('#cfOk').onclick = () => { done = true; closeSheet(); res(true); };
    });
  }

  function deleteEntry(e) {
    confirmSheet('記録を削除', '「' + e.originName + '」' + (e.drankOn ? '（' + fmtDate(e.drankOn) + '）' : '') +
      ' の記録と写真を削除します。元に戻せません。', '削除する').then((ok) => {
      if (!ok) return;
      state.entries = state.entries.filter((x) => x.id !== e.id);
      if (view.selectedId === e.id) view.selectedId = null;
      persist();
      toast('削除しました');
    });
  }

  /* ============================================================
     設定
     ============================================================ */
  function openSettings() {
    const bytes = Store.usageLocal();
    const mb = (bytes / 1048576).toFixed(2);
    const fsOk = typeof window.showSaveFilePicker === 'function';

    const body =
      '<div class="settings">' +
        '<div class="set">' +
          '<div><div class="set-label">地図の下地</div><div class="set-desc">淡色は紙の台帳に馴染みます。灰色は色が少なく、産地の点が引き立ちます。濃色は暗い画面向けです。</div></div>' +
          '<div class="set-ctl"><select id="s_style">' +
            Object.keys(TILES).map((k) => '<option value="' + k + '"' + (state.settings.mapStyle === k ? ' selected' : '') + '>' + TILES[k].label + '</option>').join('') +
          '</select></div>' +
        '</div>' +

        '<div class="set">' +
          '<div><div class="set-label">保存先のファイル</div>' +
            '<div class="set-desc">JSON ファイルに自動で書き込みます。OneDrive や Google Drive のフォルダを選ぶと、ほかのパソコンとも同期できます。</div></div>' +
          '<div class="set-ctl"><button class="link-btn" id="s_pickFile" type="button">' + (fileHandle ? '変更' : '選ぶ') + '</button>' +
            (fileHandle ? '<button class="link-btn" id="s_unlink" type="button">解除</button>' : '') + '</div>' +
        '</div>' +
      '<p class="set-note">' + (fileHandle ? '保存中: ' + esc(fileHandle.name)
        : fsOk ? 'いまはこのブラウザの中に保存しています' : 'このブラウザはファイル直保存に未対応です（Chrome か Edge をお使いください）') + '</p>' +

        '<div class="set">' +
          '<div><div class="set-label">写真の大きさ</div><div class="set-desc">取り込むときに縮小します。大きいほど綺麗で、容量も増えます。</div></div>' +
          '<div class="set-ctl"><select id="s_quality">' +
            [[1000, .7, '小さめ'], [1200, .78, '標準'], [1600, .82, 'きれい'], [2000, .85, '高画質']]
              .map(([px, q, l]) => '<option value="' + px + ',' + q + '"' + (state.settings.photoMax === px ? ' selected' : '') + '>' + l + '　' + px + 'px</option>').join('') +
          '</select></div>' +
        '</div>' +

        '<div class="set">' +
          '<div><div class="set-label">バックアップ</div><div class="set-desc">写真も含めた全記録を JSON に書き出します。別のパソコンへ移すときにも使えます。</div></div>' +
          '<div class="set-ctl"><button class="link-btn" id="s_export" type="button">書き出す</button>' +
            '<button class="link-btn" id="s_import" type="button">読み込む</button></div>' +
        '</div>' +
      '<p class="set-note">この端末の控え: ' + mb + ' MB（写真は IndexedDB に保存）' + (bytes > 4.2e6 ? '　容量が上限に近づいています' : '') + '</p>' +

        '<div class="set-danger">' +
          '<div class="set">' +
            '<div><div class="set-label">記録をすべて消す</div><div class="set-desc">この端末から、すべての記録と写真を削除します。</div></div>' +
            '<div class="set-ctl"><button class="link-btn" id="s_clear" type="button" style="color:#8E2F22">すべて消す</button></div>' +
          '</div>' +
          (state.entries.some((e) => e.sample) ?
            '<div class="set" style="border-bottom:0">' +
              '<div><div class="set-label">サンプルだけ消す</div><div class="set-desc">動作確認で入れた3件を削除します。</div></div>' +
              '<div class="set-ctl"><button class="link-btn" id="s_clearSample" type="button">消す</button></div>' +
            '</div>' : '') +
        '</div>' +
      '</div>';

    openSheet('設定', body,
      '<span class="set-version">コーヒーマップ 2.0 ・ 記録はこのパソコンの中だけに保存されます</span>' +
      '<button class="btn-quiet" data-m="cancel" type="button">閉じる</button>');

    $('#s_style').onchange = (e) => {
      state.settings.mapStyle = e.target.value;
      applyTile(e.target.value);
      persist();
    };
    $('#s_quality').onchange = (e) => {
      const [px, q] = e.target.value.split(',');
      state.settings.photoMax = +px; state.settings.photoQuality = +q;
      persist();
      toast('次の取り込みから適用します');
    };
    $('#s_pickFile').onclick = async () => {
      try {
        const h = await Store.pickSaveFile('coffee-data.json');
        fileHandle = h;
        await Store.writeHandle(h, state);
        state.settings.lastSaveName = h.name;
        setSaveNote('ok');
        render();
        toast('保存先を決めました');
        closeSheet();
        openSettings();
      } catch (err) {
        if (err && err.name === 'AbortError') return;
        toast(typeof window.showSaveFilePicker !== 'function' ? 'このブラウザは未対応です（Chrome / Edge 推奨）' : '保存先を決められませんでした', true);
      }
    };
    const un = $('#s_unlink');
    if (un) un.onclick = async () => {
      await Store.idbSet('saveFile', null);
      fileHandle = null; setSaveNote('ok'); closeSheet(); openSettings();
      toast('保存先を解除しました');
    };
    $('#s_export').onclick = () => Store.download(state, 'coffee-atlas-' + today() + '.json');
    $('#s_import').onclick = () => {
      const inp = document.createElement('input');
      inp.type = 'file'; inp.accept = '.json,application/json';
      inp.onchange = async () => {
        if (!inp.files[0]) return;
        try {
          const data = await Store.readFile(inp.files[0]);
          if (!data) throw new Error('bad');
          const ok = await confirmSheet('読み込み', data.entries.length + '件の記録で置き換えます。いまの' + state.entries.length + '件は失われます。', '読み込む');
          if (!ok) return;
          state = data;
          view.selectedId = null;
          closeSheet();
          persist();
          toast(data.entries.length + '件を読み込みました');
        } catch (err) { toast('このファイルは読み込めませんでした', true); }
      };
      inp.click();
    };
    $('#s_clear').onclick = () => {
      confirmSheet('すべて消す', 'この端末から' + state.entries.length + '件の記録と写真を削除します。元に戻せません。', 'すべて消す').then((ok) => {
        if (!ok) return;
        state.entries = []; view.selectedId = null; closeSheet(); persist(); toast('削除しました');
      });
    };
    const cs = $('#s_clearSample');
    if (cs) cs.onclick = () => {
      state.entries = state.entries.filter((e) => !e.sample);
      view.selectedId = null; closeSheet(); persist(); toast('サンプルを削除しました');
    };
  }

  /* ============================================================
     サンプル
     ============================================================ */
  function seedSamples() {
    /* 何度押しても増えないようにする。
       同じ産地・同じ日に飲んだ記録がすでにあるなら、それを除いてから足す。 */
    const mk = (o, rest) => {
      const org = G.origins.find((x) => x.id === o);
      return Object.assign({
        id: uid(), originId: org.id, originName: org.name, country: org.country, region: org.region,
        lat: org.lat, lon: org.lon, elevation: org.elev, farm: '', process: 'washed', roast: 'mid-light',
        varietal: '', rating: 6, note: '', photos: [], mainPhoto: 0, sample: true, createdAt: Date.now(), updatedAt: Date.now()
      }, rest);
    };
    const samples = [
      mk('et-yirg', { farm: 'コチャレ', roaster: 'Onibus Coffee', process: 'washed', roast: 'ultra-light', elevation: 2050, rating: 8, drankOn: '2026-11-18', note: 'ジャスミンとベルガモット。朝の一杯にちょうどいい軽さ。' }),
      mk('ke-nyeri', { farm: 'ギチュリ', roaster: 'Glitch Coffee', process: 'washed', roast: 'light', elevation: 1780, rating: 9, drankOn: '2026-11-05', note: 'カシスの酸がはっきり出る。パンに合う。' }),
      mk('br-cerrado', { farm: 'フラズオン農園', roaster: '丸山珈琲', process: 'natural', roast: 'medium', elevation: 1050, rating: 6, drankOn: '2026-10-22', note: 'ナッツとチョコ。ミルク割りでも崩れない。' })
    ];
    const key = (e) => e.originId + '|' + (e.drankOn || '');
    const have = new Set(state.entries.map(key));
    const add = samples.filter((e) => !have.has(key(e)));
    if (!add.length) return false;
    state.entries = state.entries.concat(add);
    return add.length;
  }

  /* ============================================================
     保存先の復元
     ============================================================ */
  async function restoreHandle() {
    if (typeof window.showSaveFilePicker !== 'function') return;
    const res = await Store.getHandle();
    if (!res) return;
    fileHandle = res.handle;
    if (res.granted) {
      try {
        const disk = await Store.readHandle(res.handle);
        if (disk && (disk.savedAt || 0) > (state.savedAt || 0)) {
          state = disk;
          Store.saveLocal(state);
          render();
          toast('保存先ファイルの新しい記録を読み込みました');
        }
        setSaveNote('ok');
      } catch (e) { setSaveNote('error'); }
    } else {
      const b = document.createElement('div');
      b.className = 'reveal-banner';
      b.innerHTML = '<span>保存先「' + esc(res.handle.name) + '」への接続が切れています</span><button class="link-btn" id="grantBtn" type="button">再接続</button>';
      document.body.appendChild(b);
      $('#grantBtn').onclick = async () => {
        try {
          const p = await res.handle.requestPermission({ mode: 'readwrite' });
          if (p === 'granted') {
            const disk = await Store.readHandle(res.handle);
            if (disk) { state = disk; Store.saveLocal(state); render(); }
            setSaveNote('ok');
            b.remove();
            toast('保存先に接続しました');
          }
        } catch (e) { toast('許可されませんでした', true); }
      };
      setTimeout(() => b.remove(), 14000);
    }
  }

  /* ============================================================
     操作
     ============================================================ */
  function bind() {
    $('#btnAdd').onclick = () => openEntryForm(null);
    $('#btnSettings').onclick = openSettings;
    $('#btnMapStyle').onclick = cycleTile;
    $('#modalClose').onclick = closeSheet;
    $('#modalRoot').addEventListener('click', (e) => { if (e.target.dataset.close) closeSheet(); });
    $('#lightbox').addEventListener('click', () => { $('#lightbox').hidden = true; $('#lightbox').innerHTML = ''; });

    /* スマホ: 記録一覧のシートを開閉する */
    const grip = $('#sheetGrip');
    const pageEl = $('#page');
    const toggleSheet = (force) => {
      if (!pageEl) return;
      const open = force == null ? !pageEl.classList.contains('is-open') : force;
      pageEl.classList.toggle('is-open', open);
      if (grip) grip.setAttribute('aria-expanded', open ? 'true' : 'false');
    };
    if (grip) grip.onclick = () => toggleSheet();

    /* シートのつまみを上下に払っても開閉できるようにする。
       つまみは指で押しやすいよう高さを取ってあり、上へ払うと開く。 */
    if (grip) {
      let gy = 0, gt = false, gMoved = false;
      const gStart = (ev) => {
        if (ev.touches && ev.touches.length !== 1) { gt = false; return; }
        const t = ev.touches ? ev.touches[0] : ev;
        gy = t.clientY; gt = true; gMoved = false;
      };
      const gMove = (ev) => {
        if (!gt) return;
        const t = ev.touches ? ev.touches[0] : ev;
        const dy = t.clientY - gy;
        if (Math.abs(dy) > 10) gMoved = true;
      };
      const gEnd = (ev) => {
        if (!gt) return;
        gt = false;
        const t = (ev.changedTouches && ev.changedTouches[0]) || ev;
        const dy = t.clientY - gy;
        if (!gMoved || Math.abs(dy) < 28) return;
        // 上へ払う = 開く、下へ払う = 閉じる
        toggleSheet(dy < 0);
      };
      grip.addEventListener('touchstart', gStart, { passive: true });
      grip.addEventListener('touchmove', gMove, { passive: true });
      grip.addEventListener('touchend', gEnd, { passive: true });
    }

    // 記録を選んだらシートを閉じて地図を見せる
    if (pageEl) {
      pageEl.addEventListener('click', (e) => {
        if (e.target.closest('.entry, .group-row, .org-row')) {
          if (window.matchMedia('(max-width:900px)').matches) toggleSheet(false);
        }
      });
    }
    window.__toggleSheet = toggleSheet;

    let st = null;
    $('#search').addEventListener('input', (e) => {
      clearTimeout(st);
      const v = e.target.value;
      st = setTimeout(() => { view.search = v; render(); }, 140);
    });

    $('#sortSelect').onchange = (e) => { view.sort = e.target.value; render(); };
    $('#filterProcess').onchange = (e) => { view.process = e.target.value; render(); };
    $('#filterRoast').onchange = (e) => { view.roast = e.target.value; render(); };

    $$('.view-switch[role=tablist] [data-tab]').forEach((t) => {
      t.addEventListener('click', () => {
        $$('[data-tab]').forEach((x) => x.classList.remove('is-on'));
        t.classList.add('is-on');
        view.tab = t.dataset.tab;
        $('#paneEntries').hidden = view.tab !== 'entries';
        const pr = $('#paneRank');
        if (pr) pr.hidden = view.tab !== 'rank';
        $('#paneGroups').hidden = view.tab !== 'groups';
        const po = $('#paneOrigins');
        if (po) po.hidden = view.tab !== 'origins';
        $('#pageScroll').scrollTop = 0;
      });
    });

    $$('#rankBySeg [data-rk]').forEach((b) => {
      b.addEventListener('click', () => {
        $$('#rankBySeg [data-rk]').forEach((x) => x.classList.remove('is-on'));
        b.classList.add('is-on');
        view.rankBy = b.dataset.rk;
        renderRank();
        $('#pageScroll').scrollTop = 0;
      });
    });

    $$('#groupBySeg [data-by]').forEach((b) => {
      b.addEventListener('click', () => {
        $$('#groupBySeg [data-by]').forEach((x) => x.classList.remove('is-on'));
        b.classList.add('is-on');
        view.groupBy = b.dataset.by;
        renderGroups();
      });
    });

    document.addEventListener('keydown', (e) => {
      const tag = document.activeElement ? document.activeElement.tagName : '';
      const typing = /INPUT|TEXTAREA|SELECT/.test(tag);
      if (e.key === 'Escape') {
        if (!$('#modalRoot').hidden) { closeSheet(); return; }
        if (!$('#lightbox').hidden) { $('#lightbox').hidden = true; $('#lightbox').innerHTML = ''; return; }
        if (pickMode) { stopPick(); const ed = pickEditingId ? state.entries.find((x) => x.id === pickEditingId) : null; openEntryForm(ed, pickDraft); return; }
        if (view.selectedId) { selectEntry(null); return; }
      }
      if (!typing && (e.key === 'n' || e.key === 'N') && $('#modalRoot').hidden) {
        e.preventDefault(); openEntryForm(null);
      }
    });
  }

  /* ============================================================
     起動
     ============================================================ */
  async function boot() {
    bind();
    initMap();
    render();
    setSaveNote('ok');

    /* 写真つきの記録は IndexedDB から読むので、その間だけ骨組みを出す。
       すでに localStorage の記録がある場合は、ちらつかないよう出さない。 */
    const needsHydrate = state.entries.some((e) => !e.photos || !e.photos.length);

    try {
      if (needsHydrate) showListSkeleton();
      const full = await Store.loadFull();
      if (full) {
        if (full.entries.length !== state.entries.length) {
          state = full;
          render();
        } else {
          let gained = 0;
          full.entries.forEach((fe) => {
            const cur = state.entries.find((x) => x.id === fe.id);
            if (cur && (!cur.photos || !cur.photos.length) && fe.photos && fe.photos.length) { cur.photos = fe.photos; gained++; }
          });
          if (full.customOrigins && full.customOrigins.length) state.customOrigins = full.customOrigins;
          if (gained) render();
        }
      }
    } catch (e) {
      /* 写真が読めなくても一覧は出せる。黙って続ける */
    } finally {
      clearListSkeleton();
    }

    await restoreHandle();
    positionLegend();

    window.CA = {
      view, render, persist, selectEntry, openEntryForm, elevColor,
      getMap: () => map,
      seedSamples: () => { const n = seedSamples(); if (n) persist(); return n; },
      allOrigins,
      get layers() { return { points: pointsLayer, ghosts: ghostLayer }; },
      get state() { return state; }
    };
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
