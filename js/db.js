// Polso — local storage (IndexedDB). Everything stays on this device.
//
// Stores:
//   hours    key = hour start (unix s). Per-second samples of that hour, columnar.
//   days     key = 'YYYY-MM-DD' (local). Computed metrics for the day.
//   imported key = 'YYYY-MM-DD'. Rows imported from the WHOOP CSV export.
//   meta     key = string. Device info, profile, settings, sync state.

const DB_NAME = 'polso';
const DB_VERSION = 1;
let dbp = null;

function open() {
  if (dbp) return dbp;
  dbp = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('hours')) db.createObjectStore('hours', { keyPath: 'h' });
      if (!db.objectStoreNames.contains('days')) db.createObjectStore('days', { keyPath: 'day' });
      if (!db.objectStoreNames.contains('imported')) db.createObjectStore('imported', { keyPath: 'day' });
      if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta');
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbp;
}

const done = (tx) => new Promise((res, rej) => { tx.oncomplete = res; tx.onerror = () => rej(tx.error); tx.onabort = () => rej(tx.error); });
const reqP = (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });

export async function getMeta(key, fallback = null) {
  const db = await open();
  const v = await reqP(db.transaction('meta').objectStore('meta').get(key));
  return v === undefined ? fallback : v;
}

export async function setMeta(key, value) {
  const db = await open();
  const tx = db.transaction('meta', 'readwrite');
  tx.objectStore('meta').put(value, key);
  await done(tx);
}

// ── Per-second samples ─────────────────────────────────────────────────────
// A sample: { ts, hr, rr:[ms], ax, ay, az, ppg, red, ir, amb }
// Hour block (columnar, compact): { h, ts:[], hr:[], rr:[[...]], ax:[], ay:[], az:[], red:[], ir:[], amb:[] }

const COLS = ['hr', 'ax', 'ay', 'az', 'red', 'ir', 'amb'];

export async function addSamples(samples) {
  if (!samples.length) return 0;
  const byHour = new Map();
  for (const s of samples) {
    const h = s.ts - (s.ts % 3600);
    if (!byHour.has(h)) byHour.set(h, []);
    byHour.get(h).push(s);
  }
  const db = await open();
  const tx = db.transaction('hours', 'readwrite');
  const store = tx.objectStore('hours');
  let added = 0;
  for (const [h, list] of byHour) {
    const existing = await reqP(store.get(h));
    const map = new Map();
    if (existing) {
      for (let i = 0; i < existing.ts.length; i++) {
        const row = { ts: existing.ts[i], rr: existing.rr[i] || [] };
        for (const c of COLS) row[c] = existing[c][i];
        map.set(row.ts, row);
      }
    }
    for (const s of list) { if (!map.has(s.ts)) added++; map.set(s.ts, s); }
    const rows = [...map.values()].sort((a, b) => a.ts - b.ts);
    const block = { h, ts: rows.map((r) => r.ts), rr: rows.map((r) => r.rr || []) };
    for (const c of COLS) block[c] = rows.map((r) => r[c] ?? 0);
    store.put(block);
  }
  await done(tx);
  return added;
}

// Returns samples in [from, to) as row objects, sorted.
export async function getSamples(from, to) {
  const db = await open();
  const startH = from - (from % 3600);
  const blocks = await reqP(db.transaction('hours').objectStore('hours').getAll(IDBKeyRange.bound(startH, to, false, true)));
  const out = [];
  for (const b of blocks) {
    for (let i = 0; i < b.ts.length; i++) {
      const ts = b.ts[i];
      if (ts < from || ts >= to) continue;
      const row = { ts, rr: b.rr[i] || [] };
      for (const c of COLS) row[c] = b[c][i];
      out.push(row);
    }
  }
  return out;
}

export async function sampleRange() {
  const db = await open();
  const store = db.transaction('hours').objectStore('hours');
  const first = await reqP(store.openCursor());
  const last = await reqP(store.openCursor(null, 'prev'));
  if (!first || !last) return null;
  return { from: first.value.ts[0], to: last.value.ts[last.value.ts.length - 1] };
}

export async function countHours() {
  const db = await open();
  return reqP(db.transaction('hours').objectStore('hours').count());
}

// ── Day metrics and imported rows ─────────────────────────────────────────
export async function putDay(day) {
  const db = await open();
  const tx = db.transaction('days', 'readwrite');
  tx.objectStore('days').put(day);
  await done(tx);
}

export async function getDays() {
  const db = await open();
  return reqP(db.transaction('days').objectStore('days').getAll());
}

export async function putImported(rows) {
  const db = await open();
  const tx = db.transaction('imported', 'readwrite');
  const s = tx.objectStore('imported');
  for (const r of rows) s.put(r);
  await done(tx);
}

export async function getImported() {
  const db = await open();
  return reqP(db.transaction('imported').objectStore('imported').getAll());
}

// ── Backup ─────────────────────────────────────────────────────────────────
export async function exportAll() {
  const db = await open();
  const tx = db.transaction(['hours', 'days', 'imported', 'meta']);
  const metaStore = tx.objectStore('meta');
  const keys = await reqP(metaStore.getAllKeys());
  const vals = await reqP(metaStore.getAll());
  return {
    app: 'polso',
    version: 1,
    exportedAt: new Date().toISOString(),
    hours: await reqP(tx.objectStore('hours').getAll()),
    days: await reqP(tx.objectStore('days').getAll()),
    imported: await reqP(tx.objectStore('imported').getAll()),
    meta: Object.fromEntries(keys.map((k, i) => [k, vals[i]])),
  };
}

export async function importAll(data) {
  if (!data || data.app !== 'polso') throw new Error('Questo file non è un backup di Polso');
  const db = await open();
  const tx = db.transaction(['hours', 'days', 'imported', 'meta'], 'readwrite');
  for (const b of data.hours || []) tx.objectStore('hours').put(b);
  for (const d of data.days || []) tx.objectStore('days').put(d);
  for (const r of data.imported || []) tx.objectStore('imported').put(r);
  for (const [k, v] of Object.entries(data.meta || {})) tx.objectStore('meta').put(v, k);
  await done(tx);
}

export async function wipeAll() {
  const db = await open();
  const tx = db.transaction(['hours', 'days', 'imported', 'meta'], 'readwrite');
  for (const s of ['hours', 'days', 'imported', 'meta']) tx.objectStore(s).clear();
  await done(tx);
}
