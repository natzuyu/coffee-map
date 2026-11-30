/* ============================================================
   store.js — 保存まわり
   写真入りの記録は容量が大きいので二段構え:
     1) IndexedDB（本体・数百MB級）… 写真込みの完全なデータ
     2) localStorage（軽量ミラー・写真なし）… 起動直後に出すための控え
     3) JSON ファイル（任意）… 選んだファイルへ自動で書き込み。
        OneDrive / Google Drive のフォルダを選べばクラウド同期＋世代管理
   ============================================================ */
window.Store = (function () {
  const KEY = 'coffee-atlas:v1';
  const DB  = 'coffee-atlas-store';
  const FULL = 'state-full';

  /* ---------- IndexedDB ---------- */
  let dbPromise = null;
  let idbOk = true;

  function openDb() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((res, rej) => {
      let req;
      try { req = indexedDB.open(DB, 1); } catch (e) { idbOk = false; rej(e); return; }
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv');
      };
      req.onsuccess = () => {
        const db = req.result;
        // 別タブが古いバージョンを掴んでいる等で固まらないように
        db.onversionchange = () => { try { db.close(); } catch (e) {} dbPromise = null; };
        res(db);
      };
      req.onerror = () => { idbOk = false; rej(req.error); };
      req.onblocked = () => { idbOk = false; rej(new Error('BLOCKED')); };
    });
    return dbPromise;
  }

  async function idbGet(k) {
    try {
      const db = await openDb();
      return await new Promise((res, rej) => {
        const tx = db.transaction('kv', 'readonly');
        const req = tx.objectStore('kv').get(k);
        req.onsuccess = () => res(req.result);
        req.onerror = () => rej(req.error);
      });
    } catch (e) { return null; }
  }

  async function idbSet(k, v) {
    try {
      const db = await openDb();
      return await new Promise((res, rej) => {
        const tx = db.transaction('kv', 'readwrite');
        tx.objectStore('kv').put(v, k);
        tx.oncomplete = () => res(true);
        tx.onerror = () => rej(tx.error);
        tx.onabort = () => rej(tx.error || new Error('ABORT'));
      });
    } catch (e) { return false; }
  }

  /* ---------- 形状 ---------- */
  function emptyState() {
    return {
      version: 2, entries: [], customOrigins: [],
      settings: { mapStyle: 'relief', photoMax: 1200, photoQuality: 0.78, lastSaveName: '' }
    };
  }

  function normalize(s) {
    if (!s || typeof s !== 'object') return null;
    if (!Array.isArray(s.entries)) return null;
    const base = emptyState();
    const out = Object.assign({}, base, s);
    out.settings = Object.assign({}, base.settings, s.settings || {});
    out.customOrigins = Array.isArray(s.customOrigins) ? s.customOrigins : [];
    out.entries = s.entries.filter(Boolean).map((e) => {
      e.photos = Array.isArray(e.photos) ? e.photos : [];
      return e;
    });
    return out;
  }

  /* ---------- 軽量ミラー（写真を除いた JSON） ---------- */
  function stripPhotos(state) {
    const copy = Object.assign({}, state);
    copy.entries = state.entries.map((e) => {
      const c = Object.assign({}, e);
      if (c.photos && c.photos.length) {
        c.photos = [];
        c.photoCount = e.photos.length;   // 件数だけ残す
        c.photosStripped = true;
      }
      return c;
    });
    return copy;
  }

  function saveLocal(state) {
    state.savedAt = Date.now();
    localStorage.setItem(KEY, JSON.stringify(stripPhotos(state)));
  }

  function loadLocal() {
    try {
      const raw = localStorage.getItem(KEY);
      if (!raw) return null;
      return normalize(JSON.parse(raw));
    } catch (e) { return null; }
  }

  /* ---------- 完全な状態 ---------- */
  async function loadFull() {
    const fromIdb = normalize(await idbGet(FULL));
    const fromLs = loadLocal();
    if (!fromIdb) return fromLs;
    if (!fromLs) return fromIdb;
    // localStorage 側が明らかに新しい＝IDB 保存が失敗していた場合の保険
    if ((fromLs.savedAt || 0) > (fromIdb.savedAt || 0) + 3000) return fromLs;
    return fromIdb;
  }

  async function saveFull(state) {
    state.savedAt = Date.now();
    const ok = await idbSet(FULL, state);
    if (!ok) idbOk = false;
    return ok;
  }

  /* ---------- 保存先ファイル ---------- */
  async function getHandle() {
    const h = await idbGet('saveFile');
    if (!h) return null;
    try {
      const perm = await h.queryPermission({ mode: 'readwrite' });
      return { handle: h, granted: perm === 'granted' };
    } catch (e) {
      return null;   // 壊れたハンドルは無視
    }
  }

  async function pickSaveFile(suggestName) {
    if (!window.showSaveFilePicker) throw new Error('NO_FS');
    const handle = await window.showSaveFilePicker({
      suggestedName: suggestName || 'coffee-data.json',
      types: [{ description: 'コーヒーマップ データ', accept: { 'application/json': ['.json'] } }]
    });
    await idbSet('saveFile', handle);
    return handle;
  }

  async function writeHandle(handle, state) {
    const w = await handle.createWritable();
    await w.write(JSON.stringify(state, null, 2));
    await w.close();
    return handle.name;
  }

  async function readHandle(handle) {
    const f = await handle.getFile();
    return normalize(JSON.parse(await f.text()));
  }

  /* ---------- エクスポート / インポート ---------- */
  function download(state, name) {
    const blob = new Blob([JSON.stringify(state, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name || ('coffee-atlas-' + new Date().toISOString().slice(0, 10) + '.json');
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 8000);
  }

  function readFile(file) {
    return new Promise((res, rej) => {
      const r = new FileReader();
      r.onload = () => { try { res(normalize(JSON.parse(r.result))); } catch (e) { rej(e); } };
      r.onerror = () => rej(r.error);
      r.readAsText(file);
    });
  }

  /* ---------- 画像の縮小 ---------- */
  async function compress(file, maxDim, quality) {
    maxDim = maxDim || 1200; quality = quality || 0.78;
    let bmp;
    try { bmp = await createImageBitmap(file); }
    catch (e) {
      const url = URL.createObjectURL(file);
      bmp = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = url; });
    }
    const W = bmp.width, H = bmp.height;
    const scale = Math.min(1, maxDim / Math.max(W, H));
    const w = Math.max(1, Math.round(W * scale)), h = Math.max(1, Math.round(H * scale));
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    const ctx = c.getContext('2d');
    ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(bmp, 0, 0, w, h);
    if (bmp.close) bmp.close();
    return { data: c.toDataURL('image/jpeg', quality), w, h };
  }

  /* ---------- 容量 ---------- */
  function usageLocal() {
    try { return (localStorage.getItem(KEY) || '').length * 2; } catch (e) { return 0; }
  }

  async function usageFull() {
    const s = await idbGet(FULL);
    if (!s) return 0;
    try { return JSON.stringify(s).length * 2; } catch (e) { return 0; }
  }

  function storageEstimate() {
    if (navigator.storage && navigator.storage.estimate) return navigator.storage.estimate().catch(() => null);
    return Promise.resolve(null);
  }

  return {
    KEY, emptyState, normalize, loadLocal, saveLocal, loadFull, saveFull,
    stripPhotos, getHandle, pickSaveFile, writeHandle, readHandle,
    download, readFile, compress, usageLocal, usageFull, storageEstimate,
    idbGet, idbSet, get idbOk() { return idbOk; }
  };
})();
