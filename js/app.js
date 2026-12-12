// Polso — screens and wiring.
import * as db from './db.js';
import { Strap, bluetoothAvailable } from './ble.js';
import { computeDay, DEFAULT_PROFILE } from './metrics.js';
import { biologicalAge, bioAgeSeries } from './bioage.js';
import { importFiles } from './importcsv.js';
import { readZip } from './unzip.js';
import { ring, line, hypnogram, recoveryColor } from './charts.js';

const $ = (id) => document.getElementById(id);
const localDay = (date) => { const d = new Date(date); d.setMinutes(d.getMinutes() - d.getTimezoneOffset()); return d.toISOString().slice(0, 10); };
const todayKey = () => localDay(new Date());
const shiftDay = (key, n) => { const d = new Date(key + 'T12:00:00'); d.setDate(d.getDate() + n); return localDay(d); };
const hm = (min) => (min == null || !Number.isFinite(min) ? '--' : `${Math.floor(min / 60)}h ${String(Math.round(min % 60)).padStart(2, '0')}m`);
const r0 = (v) => (v == null || !Number.isFinite(v) ? '--' : Math.round(v));
const r1 = (v) => (v == null || !Number.isFinite(v) ? '--' : (Math.round(v * 10) / 10).toLocaleString('it-IT'));
const hhmm = (ts) => new Date(ts * 1000).toLocaleTimeString('it-IT', { hour: '2-digit', minute: '2-digit' });
const meanOf = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : null);
const sdOf = (a) => { if (a.length < 2) return 0; const m = meanOf(a); return Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / (a.length - 1)); };

let profile = { ...DEFAULT_PROFILE };
let current = todayKey();
let activeView = 'today';
// The log survives page reloads (iOS may reload Bluefy's page after a suspend).
const LOG_KEY = 'polsoLog';
const logLines = (() => { try { return JSON.parse(localStorage.getItem(LOG_KEY) || '[]').slice(-400); } catch { return []; } })();
let logSaveT = null;
function log(msg) {
  const d = new Date();
  logLines.push(`${d.toLocaleDateString('it-IT', { day: '2-digit', month: '2-digit' })} ${d.toLocaleTimeString('it-IT')}  ${msg}`);
  while (logLines.length > 400) logLines.shift();
  $('log').textContent = logLines.join('\n');
  $('log').scrollTop = 1e9;
  clearTimeout(logSaveT);
  logSaveT = setTimeout(() => { try { localStorage.setItem(LOG_KEY, JSON.stringify(logLines)); } catch {} }, 300);
}
document.addEventListener('click', () => { if (strap.connected && !wakeLock && wakeState !== 'unsupported') keepAwake(true); });
window.addEventListener('pagehide', () => { try { log('Pagina chiusa o sospesa'); localStorage.setItem(LOG_KEY, JSON.stringify(logLines)); } catch {} });

// ── Keep the screen on while the strap is connected ─────────────────────
// iOS suspends Bluefy when the screen auto-locks (often after 1 minute):
// that drops Bluetooth and may reload the page.
let wakeLock = null, wakeState = 'off';
async function keepAwake(on) {
  if (!on) { try { await wakeLock?.release(); } catch {} wakeLock = null; wakeState = 'off'; return; }
  if (wakeLock || document.visibilityState !== 'visible') return;
  if (!('wakeLock' in navigator)) { if (wakeState !== 'unsupported') log('Schermo sempre acceso: non supportato da questo browser'); wakeState = 'unsupported'; return; }
  try {
    wakeLock = await navigator.wakeLock.request('screen');
    wakeState = 'on';
    log('Schermo sempre acceso: attivo');
    wakeLock.addEventListener('release', () => { wakeLock = null; if (wakeState === 'on') wakeState = 'released'; });
  } catch (e) { wakeState = 'failed'; log(`Schermo sempre acceso: non riuscito (${e.message})`); }
}

// ── Navigation ───────────────────────────────────────────────────────────
const TITLES = { today: 'Oggi', sleep: 'Sonno', health: 'Salute', age: 'Età biologica', band: 'Bracciale', profile: 'Profilo' };
function show(view) {
  activeView = view;
  document.querySelectorAll('nav.tabs button').forEach((x) => x.classList.toggle('active', x.dataset.view === view));
  document.querySelectorAll('section.view').forEach((s) => s.classList.toggle('active', s.id === `view-${view}`));
  $('screenTitle').textContent = TITLES[view];
  window.scrollTo(0, 0);
  render();
}
document.querySelectorAll('nav.tabs button').forEach((b) => b.addEventListener('click', () => show(b.dataset.view)));
$('btnProfile').addEventListener('click', () => show('profile'));
document.querySelectorAll('.dial').forEach((b) => b.addEventListener('click', () => {
  const go = b.dataset.go;
  if (go === 'today-strain') $('coachCard').scrollIntoView({ behavior: 'smooth' });
  else show(go);
}));

function render() {
  if (activeView === 'today') renderToday();
  else if (activeView === 'sleep') renderSleep();
  else if (activeView === 'health') renderHealth();
  else if (activeView === 'age') renderAge();
  else if (activeView === 'band') renderChecks();
}

function setStatus(state, text) {
  const el = $('status');
  el.className = 'status-pill' + (state === 'on' ? ' on' : state === 'busy' ? ' busy' : '');
  el.querySelector('.t').textContent = text;
}

// ── Strap ────────────────────────────────────────────────────────────────
const strap = new Strap({ store: (samples) => db.addSamples(samples), log });
let syncing = false;

function banner({ title, sub, button = null, progress = null, hide = false }) {
  const b = $('syncBanner');
  b.hidden = hide;
  if (hide) return;
  $('sbTitle').textContent = title;
  $('sbSub').textContent = sub || '';
  $('sbBtn').hidden = !button;
  if (button) $('sbBtn').textContent = button;
  $('sbProgress').hidden = progress == null;
  if (progress != null) $('sbBar').style.width = `${progress}%`;
}

strap.addEventListener('status', (e) => {
  const s = e.detail.state;
  const on = s === 'connected';
  $('btnConnect').disabled = on || s === 'connecting';
  $('btnSync').disabled = !on || syncing;
  $('btnDisconnect').disabled = !on;
  $('btnLive').disabled = !on;
  if (s === 'connecting') { setStatus('busy', 'Collegamento…'); banner({ title: 'Collegamento al bracciale…', sub: 'Tieni il bracciale vicino al telefono.' }); }
  else if (on) { reconnectTries = 0; keepAwake(true); if (syncing) setStatus('busy', 'Scarico dati…'); else setStatus('on', 'Collegato'); }
  else {
    setStatus('', 'Non collegato');
    keepAwake(false);
    if (!strap.userClosed && strap.device && document.visibilityState === 'visible') scheduleReconnect();
    $('btnLive').textContent = 'Avvia';
    if (!syncing) offerConnect();
  }
  renderChecks();
});

strap.addEventListener('info', (e) => { renderBandStats(e.detail); renderChecks(); });

strap.addEventListener('sync', async (e) => {
  const d = e.detail;
  if (d.phase === 'start') {
    syncing = true;
    setStatus('busy', 'Scarico dati…');
    $('btnSync').disabled = true;
    banner({ title: 'Scarico dei dati in corso', sub: 'Tieni Polso aperto e il bracciale vicino.', progress: 2 });
    $('syncText').textContent = 'Scarico dei dati in corso: tieni il bracciale vicino e questa pagina aperta.';
  } else if (d.phase === 'progress') {
    const when = d.lastTs ? new Date(d.lastTs * 1000).toLocaleString('it-IT', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '';
    const sub = `${d.saved.toLocaleString('it-IT')} secondi salvati${when ? ` · arrivato a ${when}` : ''}`;
    banner({ title: 'Scarico dei dati in corso', sub, progress: d.pct ?? 5 });
    if (d.pct != null) $('syncBar').style.width = `${d.pct.toFixed(0)}%`;
    $('syncText').textContent = sub;
  } else if (d.phase === 'done') {
    syncing = false;
    setStatus(strap.connected ? 'on' : '', strap.connected ? 'Collegato' : 'Non collegato');
    $('btnSync').disabled = !strap.connected;
    if (!d.error) $('syncBar').style.width = '100%';
    $('syncText').textContent = d.error ? `Interrotto: ${d.error}` : `Fatto. ${d.saved.toLocaleString('it-IT')} secondi nuovi salvati.`;
    await db.setMeta('lastSync', Date.now());
    await db.setMeta('lastSyncResult', { at: Date.now(), error: d.error || null, saved: d.saved, received: d.received, valid: d.valid,
      rejected: d.rejected, batches: d.batches, firstTs: d.firstTs, lastTs: d.lastTs, versions: d.versions });
    banner({ title: d.error ? 'Scarico interrotto' : 'Calcolo dei punteggi…', sub: d.error || 'Un momento.', button: d.error ? 'Riprova' : null });
    await recomputeRecent(d.lastTs);
    if (!d.error) banner({ title: 'Dati aggiornati', sub: `Ultimo scarico: ${new Date().toLocaleTimeString('it-IT', { hour: '2-digit', minute: '2-digit' })}` });
    if (!d.error) setTimeout(() => { if (!syncing) banner({ hide: true }); }, 4000);
    render();
    renderChecks();
  }
});

let liveSeries = [];
const LIVE_MSG = {
  queued: 'Partirà da solo appena finisce lo scarico dei dati.',
  waiting: 'In attesa del primo battito dal bracciale…',
  silent: 'Il bracciale non manda ancora il battito: ho ripetuto la richiesta. Controlla che sia al polso e ben aderente.',
  off: 'Fermato.',
};
strap.addEventListener('live', (e) => {
  const d = e.detail;
  if (d.state !== 'data') {
    $('liveStatus').textContent = LIVE_MSG[d.state] || '';
    $('btnLive').textContent = d.state === 'off' ? 'Avvia' : 'Ferma';
    if (d.state !== 'silent') $('liveHr').innerHTML = '--<small> bpm</small>';
    return;
  }
  const { hr, wearing } = d;
  if (!hr || !wearing) {
    $('liveHr').innerHTML = '--<small> bpm</small>';
    $('liveStatus').textContent = 'Il bracciale dice che non è al polso: indossalo ben aderente, sensore sulla pelle.';
    return;
  }
  $('liveStatus').textContent = 'Battito in tempo reale dal bracciale.';
  $('liveHr').innerHTML = `${hr}<small> bpm</small>`;
  liveSeries.push({ t: Math.floor(Date.now() / 1000), v: hr });
  if (liveSeries.length > 300) liveSeries.shift();
  line($('liveChart'), liveSeries, { color: 'var(--hr)', height: 110 });
});

// Unexpected drop: try to reconnect to the same strap a few times, no chooser.
let reconnectTries = 0, reconnectT = null;
function scheduleReconnect() {
  if (reconnectT || reconnectTries >= 3) return;
  reconnectTries++;
  const wait = 2000 * reconnectTries;
  log(`Collegamento perso: riprovo tra ${wait / 1000} s (tentativo ${reconnectTries}/3)`);
  banner({ title: 'Collegamento perso', sub: 'Mi ricollego da solo…' });
  reconnectT = setTimeout(() => { reconnectT = null; if (!strap.connected) connectAndSync(strap.device); }, wait);
}

async function connectAndSync(known = null) {
  try {
    if (strap.connected) { await strap.syncHistory(); return; }
    await strap.connect(known); // connecting starts the download by itself
  } catch (err) {
    log(`Errore: ${err.message}`);
    setStatus('', 'Non collegato');
    $('btnConnect').disabled = false;
    if (err.name === 'NotFoundError') offerConnect();
    else banner({ title: 'Collegamento non riuscito', sub: err.message, button: 'Riprova' });
  }
}

function offerConnect() {
  if (!bluetoothAvailable()) { banner({ hide: true }); return; }
  banner({ title: 'Scarica i dati del bracciale', sub: 'Un tocco: Polso si collega e scarica da solo.', button: 'Collega e scarica' });
}

$('sbBtn').addEventListener('click', () => connectAndSync());
$('btnConnect').addEventListener('click', () => connectAndSync());
$('btnSync').addEventListener('click', () => strap.syncHistory().catch((err) => log(`Errore: ${err.message}`)));
$('btnDisconnect').addEventListener('click', () => strap.disconnect());
$('btnLive').addEventListener('click', async () => {
  try {
    const on = !(strap.liveOn || strap.liveWanted);
    if (on) liveSeries = [];
    await strap.setLive(on);
  } catch (err) { $('liveStatus').textContent = `Errore: ${err.message}`; }
});
$('btnCopyLog').addEventListener('click', () => copyText(logLines.join('\n'), 'Registro copiato'));
$('btnCopyReport').addEventListener('click', async () => {
  const rows = await checkRows();
  const txt = ['POLSO — rapporto', `Data: ${new Date().toLocaleString('it-IT')}`, `Browser: ${navigator.userAgent}`, '',
    ...rows.map((r) => `[${{ ok: 'OK', warn: '!!', no: '--', bad: 'XX' }[r.st]}] ${r.t}: ${r.d}`), '', 'REGISTRO', ...logLines].join('\n');
  copyText(txt, 'Rapporto copiato: incollalo nella chat');
});
function copyText(t, msg) {
  const done = () => alert(msg);
  if (navigator.clipboard?.writeText) navigator.clipboard.writeText(t).then(done, () => fallbackCopy(t, done));
  else fallbackCopy(t, done);
}
function fallbackCopy(t, done) {
  const ta = document.createElement('textarea'); ta.value = t; document.body.appendChild(ta); ta.select();
  try { document.execCommand('copy'); done(); } catch { alert('Copia non riuscita'); }
  ta.remove();
}

// ── Checks: is everything working? ───────────────────────────────────────
const fmtTs = (ts) => new Date(ts * 1000).toLocaleString('it-IT', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
async function checkRows() {
  const info = strap.info;
  const rows = [];
  rows.push(bluetoothAvailable() ? { st: 'ok', t: 'Bluetooth del browser', d: 'Disponibile' } : { st: 'bad', t: 'Bluetooth del browser', d: 'Non disponibile: usa Bluefy' });
  rows.push(strap.connected ? { st: 'ok', t: 'Collegamento', d: `Collegato a ${strap.device?.name || 'bracciale'}` } : { st: 'no', t: 'Collegamento', d: 'Non collegato in questo momento' });
  if (strap.connected) rows.push(wakeState === 'on' ? { st: 'ok', t: 'Schermo sempre acceso', d: 'Attivo finché Polso è collegato' }
    : { st: 'warn', t: 'Schermo sempre acceso', d: 'Non disponibile in questo browser: imposta Blocco automatico su "Mai" mentre scarichi' });
  rows.push(info.battery != null || info.serial ? { st: 'ok', t: 'Il bracciale risponde', d: `${info.serial ? `Seriale ${info.serial}` : ''}${info.battery != null ? ` · batteria ${Math.round(info.battery)}%` : ''}` }
    : { st: strap.connected ? 'warn' : 'no', t: 'Il bracciale risponde', d: strap.connected ? 'Nessuna risposta ai comandi finora' : 'Da verificare dopo il collegamento' });
  if (info.clockDrift != null) rows.push(Math.abs(info.clockDrift) < 120 ? { st: 'ok', t: 'Orologio del bracciale', d: 'Sincronizzato con il telefono' } : { st: 'warn', t: 'Orologio del bracciale', d: `Scarto di ${info.clockDrift} s` });
  else if (strap.phoneClockSuspect) rows.push({ st: 'bad', t: 'Orologio', d: "L'ora del telefono sembra sbagliata: scarico bloccato per sicurezza" });
  rows.push(info.range ? { st: 'ok', t: 'Dati presenti sul bracciale', d: `Dal ${fmtTs(info.range.oldest)} al ${fmtTs(info.range.newest)}` }
    : { st: 'no', t: 'Dati presenti sul bracciale', d: strap.connected ? 'Non ancora letti' : 'Da verificare dopo il collegamento' });
  const last = await db.getMeta('lastSyncResult');
  if (syncing) rows.push({ st: 'warn', t: 'Scarico', d: 'In corso: tieni Polso aperto' });
  else if (!last) rows.push({ st: 'no', t: 'Ultimo scarico', d: 'Nessuno scarico completato finora' });
  else {
    const when = new Date(last.at).toLocaleString('it-IT', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
    const st = last.error ? 'bad' : last.received && !last.valid ? 'bad' : last.saved ? 'ok' : 'warn';
    const what = last.error ? `interrotto: ${last.error}` : last.received == null ? `${last.saved} secondi salvati`
      : `${last.received} record ricevuti, ${last.valid} validi, ${last.saved} secondi nuovi salvati`;
    rows.push({ st, t: 'Ultimo scarico', d: `${when}: ${what}${last.firstTs ? ` (dal ${fmtTs(last.firstTs)} al ${fmtTs(last.lastTs)})` : ''}` });
  }
  const range = await db.sampleRange();
  const hours = await db.countHours();
  rows.push(range ? { st: 'ok', t: 'Dati salvati sul telefono', d: `${hours} ore, dal ${fmtTs(range.from)} al ${fmtTs(range.to)}` } : { st: 'no', t: 'Dati salvati sul telefono', d: 'Ancora nessuno' });
  const days = await db.getDays();
  const withSleep = days.filter((d) => d.sleep).length;
  const withRec = days.filter((d) => d.recovery != null).length;
  const p = profile.birthYear && profile.sex && profile.weightKg;
  rows.push(p ? { st: 'ok', t: 'Profilo', d: 'Completo' } : { st: 'warn', t: 'Profilo', d: 'Incompleto: servono anno di nascita, sesso e peso' });
  rows.push(days.length ? { st: withSleep ? 'ok' : 'warn', t: 'Giorni elaborati', d: `${days.length} giorni, ${withSleep} con il sonno, ${withRec} con il recupero (il recupero arriva dopo 14 notti)` }
    : { st: 'no', t: 'Giorni elaborati', d: range ? 'Servono almeno 10 minuti di dati in un giorno' : 'Nessuno' });
  return rows;
}
async function renderChecks() {
  const rows = await checkRows();
  const icon = { ok: '✓', warn: '!', no: '–', bad: '✕' };
  $('checks').innerHTML = rows.map((r) => `<div class="check"><span class="ic ${r.st}">${icon[r.st]}</span><b>${r.t}</b><span class="d">${r.d}</span></div>`).join('');
}
$('autoSync').addEventListener('change', (e) => db.setMeta('autoSync', e.target.checked));

// Auto: when Polso opens (or comes back to the foreground) reconnect to the
// known strap without the chooser if the browser allows it; otherwise show a
// one-tap banner.
let lastAuto = 0;
async function autoConnect() {
  if (!bluetoothAvailable() || strap.connected || syncing) return;
  if (!(await db.getMeta('autoSync', true))) { offerConnect(); return; }
  if (Date.now() - lastAuto < 60000) return;
  lastAuto = Date.now();
  const known = await strap.knownDevice();
  if (known) { log('Ricollegamento automatico al bracciale'); connectAndSync(known); }
  else offerConnect();
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    if (strap.connected) keepAwake(true);
    else if (strap.device && !strap.userClosed) { reconnectTries = 0; scheduleReconnect(); }
    else autoConnect();
  } else log('Polso in secondo piano: iOS può staccare il Bluetooth');
});

function renderBandStats(info = strap.info) {
  const items = [
    ['Batteria', info.battery != null ? `${r0(info.battery)}<small>%</small>` : '--', info.charging ? 'in carica' : ''],
    ['Al polso', info.wrist == null ? '--' : info.wrist ? 'Sì' : 'No', ''],
    ['Seriale', info.serial || '--', ''],
    ['Dati sul bracciale', info.range ? `${Math.max(0, Math.round((info.range.newest - info.range.oldest) / 3600))}<small>h</small>` : '--',
      info.range ? `dal ${new Date(info.range.oldest * 1000).toLocaleDateString('it-IT')}` : ''],
  ];
  $('bandStats').innerHTML = items.map(([k, v, d]) => `<div class="stat"><div class="k">${k}</div><div class="v">${v}</div><div class="d">${d}</div></div>`).join('');
}

function renderSupport() {
  const el = $('btSupport');
  if (bluetoothAvailable()) { el.style.display = 'none'; return; }
  el.innerHTML = `<h2>Bluetooth non disponibile</h2>
    <p>Questo browser non permette alle pagine web di usare il Bluetooth.</p>
    <p class="muted small">Su iPhone installa <b>Bluefy – Web BLE Browser</b> dall'App Store e apri questo indirizzo lì dentro. Su Mac, Windows o Android usa Chrome o Edge.</p>`;
}

// ── Day computation ──────────────────────────────────────────────────────
async function computeAndStore(key) {
  const startPrev = new Date(shiftDay(key, -1) + 'T12:00:00').getTime() / 1000;
  const end = new Date(shiftDay(key, 1) + 'T00:00:00').getTime() / 1000;
  const samples = await db.getSamples(startPrev, end);
  if (samples.length < 600) return null;
  const days = await db.getDays();
  const prior = days.filter((d) => d.day < key).sort((a, b) => a.day.localeCompare(b.day));
  const imported = (await db.getImported()).filter((d) => d.day < key);
  const res = computeDay(key, samples, profile, prior, imported);
  if (res) await db.putDay(res);
  return res;
}

async function recomputeRecent(lastTs) {
  const range = await db.sampleRange();
  if (!range) return;
  let from = localDay(new Date(range.from * 1000));
  const lastDone = await db.getMeta('computedThrough');
  if (lastDone && lastDone > from) from = shiftDay(lastDone, -2);
  const to = localDay(new Date(Math.max(range.to, lastTs || 0) * 1000));
  for (let k = from; k <= to; k = shiftDay(k, 1)) await computeAndStore(k);
  await db.setMeta('computedThrough', to);
}

async function mergedDays() {
  const days = await db.getDays();
  const imp = await db.getImported();
  const map = new Map(imp.map((r) => [r.day, { ...r, _src: 'whoop' }]));
  for (const d of days) map.set(d.day, { ...(map.get(d.day) || {}), ...d, _src: 'polso' });
  return [...map.values()].sort((a, b) => a.day.localeCompare(b.day));
}

async function getDay(key) {
  const all = await mergedDays();
  return { d: all.find((x) => x.day === key) || null, all };
}

const sleepMin = (d) => d?.sleep?.asleepMin ?? d?.asleepMin ?? null;
const sleepPerf = (d) => d?.sleep?.performance ?? d?.sleepPerformance ?? null;
const respOf = (d) => d?.resp ?? d?.respRate ?? null;

// ── Today ────────────────────────────────────────────────────────────────
async function renderToday() {
  const key = current;
  $('dayLabel').textContent = key === todayKey() ? 'Oggi' : new Date(key + 'T12:00:00').toLocaleDateString('it-IT', { weekday: 'long', day: 'numeric', month: 'long' });
  $('nextDay').disabled = key >= todayKey();
  const { d } = await getDay(key);
  const rec = d?.recovery ?? null, strain = d?.strain ?? null, perf = sleepPerf(d);

  ring($('dialSleep'), { value: perf, max: 100, color: 'var(--sleep)', text: perf == null ? '--' : `${r0(perf)}%` });
  ring($('dialRecovery'), { value: rec, max: 100, color: recoveryColor(rec), text: rec == null ? '--' : `${r0(rec)}%` });
  ring($('dialStrain'), { value: strain, max: 21, color: 'var(--strain)', text: r1(strain) });

  // Coach card: what today's recovery means for effort.
  const target = d?.strainTarget || (rec == null ? null : rec < 26 ? [0, 5] : rec < 37 ? [5, 10] : rec < 61 ? [9, 14] : [13, 18]);
  if (rec != null) {
    const [label, advice] = rec < 26 ? ['Riposo', 'Il corpo è sotto sforzo: oggi privilegia riposo e attività leggere.']
      : rec < 37 ? ['Vai piano', 'Recupero basso: allenamento leggero o tecnico.']
      : rec < 61 ? ['Regolare', 'Puoi allenarti normalmente.']
      : ['Pronto', 'Ottimo recupero: buona giornata per spingere.'];
    const pct = (v) => (v / 21) * 100;
    $('coachCard').innerHTML = `<div class="coach"><div class="badge" style="background:${recoveryColor(rec)}">${r0(rec)}</div>
      <div><b>${label}</b><span class="muted small">${advice}</span></div></div>
      ${target ? `<p class="small" style="margin-top:12px">Sforzo consigliato oggi: <b>${target[0]}–${target[1]}</b> · fatto finora: <b>${r1(strain)}</b></p>
      <div class="target-bar"><div class="band" style="left:${pct(target[0])}%;width:${pct(target[1] - target[0])}%"></div>${strain != null ? `<div class="now" style="left:calc(${pct(strain)}% - 2px)"></div>` : ''}</div>
      <div class="scale"><span>0</span><span>7</span><span>14</span><span>21</span></div>` : ''}`;
  } else {
    $('coachCard').innerHTML = `<h2>Consiglio del giorno</h2><p class="muted small">${d ? 'Il recupero di oggi non è ancora disponibile.' : 'Nessun dato per questo giorno.'}</p>`;
  }

  const stats = [
    ['HRV', r0(d?.hrv), 'ms'],
    ['Battito a riposo', r0(d?.rhr), 'bpm'],
    ['Respirazione', r1(respOf(d)), 'atti/min'],
    ['Sonno', hm(sleepMin(d)), ''],
    ['Calorie', r0(d?.kcal), 'kcal'],
    ['Battito medio / max', `${r0(d?.avgHr)} / ${r0(d?.maxHr)}`, 'bpm'],
  ];
  if (d?._src === 'whoop' && d?.spo2 != null) stats.push(['SpO2 (WHOOP)', r1(d.spo2), '%']);
  if (d?._src === 'whoop' && d?.skinTemp != null) stats.push(['Temp. pelle (WHOOP)', r1(d.skinTemp), '°C']);
  $('todayStats').innerHTML = stats.map(([k, v, u]) => `<div class="stat"><div class="k">${k}</div><div class="v">${v}<small>${u}</small></div></div>`).join('');

  if (d?.hrSeries?.length) line($('dayHrChart'), d.hrSeries, { color: 'var(--hr)', height: 150 });
  else $('dayHrChart').innerHTML = `<p class="muted small">${d?._src === 'whoop' ? 'Giorno dallo storico WHOOP: niente dettaglio minuto per minuto.' : 'Nessun dato. Collega il bracciale e scarica i dati.'}</p>`;

  const notes = [...(d?.notes || [])];
  if (!d) {
    const range = await db.sampleRange();
    notes.push(range ? `Nessun dato per questo giorno. Sul telefono ci sono dati dal ${fmtTs(range.from)} al ${fmtTs(range.to)}: usa le frecce in alto per andarci.` : 'Nessun dato salvato finora: collega il bracciale e scarica i dati.');
  } else if (!d.sleep && d._src !== 'whoop') notes.push('Sonno e recupero compaiono dopo una notte intera con il bracciale al polso.');
  const last = await db.getMeta('lastSync');
  if (last) notes.push(`Ultimo scarico dati: ${new Date(last).toLocaleString('it-IT')}`);
  $('todayNotes').hidden = !notes.length;
  $('todayNotes').innerHTML = `<h2>Note</h2>${notes.map((n) => `<p class="muted small">${n}</p>`).join('')}`;
}
$('prevDay').addEventListener('click', () => { current = shiftDay(current, -1); renderToday(); });
$('nextDay').addEventListener('click', () => { if (current < todayKey()) { current = shiftDay(current, 1); renderToday(); } });

// ── Sleep ────────────────────────────────────────────────────────────────
async function renderSleep() {
  const { d, all } = await getDay(current);
  const s = d?.sleep;
  const perf = sleepPerf(d);
  ring($('sleepDial'), { value: perf, max: 100, color: 'var(--sleep)', text: perf == null ? '--' : `${r0(perf)}%`, sub: 'prestazione' });
  $('sleepHours').textContent = hm(sleepMin(d));
  $('sleepRange').textContent = s?.start ? `${hhmm(s.start)} → ${hhmm(s.end)}` : d?.sleepOnset ? `${d.sleepOnset.slice(11, 16)} → ${d.wakeOnset?.slice(11, 16) || ''}` : 'Nessun sonno per questa notte';
  const need = s?.needMin ?? d?.sleepNeedMin;
  $('sleepNeedLine').textContent = need ? `Bisogno stimato: ${hm(need)}` : '';
  hypnogram($('hypnogram'), s?.segments);
  const g = (k, imk) => s?.[k] ?? d?.[imk];
  const parts = [['awakeMin', 'awakeMin', 'var(--st-wake)'], ['remMin', 'remMin', 'var(--st-rem)'], ['lightMin', 'lightMin', 'var(--st-light)'], ['deepMin', 'deepMin', 'var(--st-deep)']];
  const tot = parts.reduce((a, [k, ik]) => a + (g(k, ik) || 0), 0);
  $('stageBar').innerHTML = tot ? parts.map(([k, ik, c]) => `<div style="width:${((g(k, ik) || 0) / tot) * 100}%;background:${c}"></div>`).join('') : '';
  const items = [
    ['Tempo a letto', hm(g('inBedMin', 'inBedMin'))],
    ['Profondo', hm(g('deepMin', 'deepMin'))],
    ['REM', hm(g('remMin', 'remMin'))],
    ['Leggero', hm(g('lightMin', 'lightMin'))],
    ['Sveglio', hm(g('awakeMin', 'awakeMin'))],
    ['Efficienza', `${r0(g('efficiency', 'sleepEfficiency'))}%`],
    ['Debito di sonno', hm(g('debtMin', 'sleepDebtMin'))],
    ['Risvegli', r0(s?.disturbances)],
    ['Regolarità', `${r0(g('consistency', 'sleepConsistency'))}%`],
    ['Respirazione', `${r1(respOf(d))} atti/min`],
  ];
  $('sleepStats').innerHTML = items.map(([k, v]) => `<div class="stat"><div class="k">${k}</div><div class="v" style="font-size:18px">${v}</div></div>`).join('');
  line($('sleepTrend'), series(all, 14, (x) => (sleepMin(x) != null ? sleepMin(x) / 60 : null)), { color: 'var(--sleep)', bars: true, yMin: 0, unit: 'h', timeFmt: 'dm', height: 130 });
}

function series(all, n, pick) {
  const byDay = new Map(all.map((d) => [d.day, d]));
  const end = todayKey(), out = [];
  for (let k = shiftDay(end, -(n - 1)); k <= end; k = shiftDay(k, 1)) {
    const d = byDay.get(k);
    out.push({ t: new Date(k + 'T12:00:00').getTime() / 1000, v: d ? pick(d) : null });
  }
  return out;
}

// ── Health monitor + trends ──────────────────────────────────────────────
async function renderHealth() {
  const { d, all } = await getDay(current);
  const prev = all.filter((x) => x.day < current).slice(-30);
  const metrics = [
    { name: 'Variabilità cardiaca (HRV)', unit: 'ms', pick: (x) => x.hrv, fmt: r0 },
    { name: 'Battito a riposo', unit: 'bpm', pick: (x) => x.rhr, fmt: r0 },
    { name: 'Frequenza respiratoria', unit: 'atti/min', pick: respOf, fmt: r1 },
    { name: 'Ore di sonno', unit: '', pick: (x) => (sleepMin(x) != null ? sleepMin(x) / 60 : null), fmt: (v) => hm(v * 60) },
    { name: 'Recupero', unit: '%', pick: (x) => x.recovery, fmt: r0 },
  ];
  $('monitor').innerHTML = metrics.map((m) => {
    const hist = prev.map(m.pick).filter((v) => v != null && Number.isFinite(v));
    const v = d ? m.pick(d) : null;
    if (hist.length < 5) return `<div class="monitor-row"><span class="name">${m.name}</span><span class="val">${v == null ? '--' : m.fmt(v)} <small class="muted">${m.unit}</small></span><span class="sub">Intervallo abituale: servono almeno 5 giorni di dati (ora ${hist.length}).</span></div>`;
    const mu = meanOf(hist), s = Math.max(sdOf(hist), Math.abs(mu) * 0.03);
    const lo = mu - s, hi = mu + s;
    const min = Math.min(...hist, v ?? mu, lo) , max = Math.max(...hist, v ?? mu, hi);
    const pos = (x) => ((x - min) / (max - min || 1)) * 100;
    const inRange = v != null && v >= lo && v <= hi;
    const color = v == null ? 'var(--line)' : inRange ? 'var(--rec-high)' : 'var(--rec-mid)';
    const status = v == null ? 'nessun dato stanotte' : inRange ? 'nella norma per te' : v > hi ? 'sopra il tuo solito' : 'sotto il tuo solito';
    return `<div class="monitor-row"><span class="name">${m.name}</span><span class="val">${v == null ? '--' : m.fmt(v)} <small class="muted">${m.unit}</small></span>
      <div class="range"><div class="band" style="left:${pos(lo)}%;width:${pos(hi) - pos(lo)}%"></div>${v != null ? `<div class="pt" style="left:${pos(v)}%;background:${color}"></div>` : ''}</div>
      <span class="sub">${status} · abituale ${m.fmt(lo)}–${m.fmt(hi)} ${m.unit}</span></div>`;
  }).join('');

  const N = 30;
  line($('trendRecovery'), series(all, N, (x) => x.recovery), { bars: true, color: recoveryColor, yMin: 0, yMax: 100, timeFmt: 'dm' });
  line($('trendHrv'), series(all, N, (x) => x.hrv), { color: 'var(--accent)', timeFmt: 'dm' });
  line($('trendRhr'), series(all, N, (x) => x.rhr), { color: 'var(--hr)', timeFmt: 'dm' });
  line($('trendResp'), series(all, N, respOf), { color: 'var(--sleep)', timeFmt: 'dm' });
  line($('trendStrain'), series(all, N, (x) => x.strain), { bars: true, color: 'var(--strain)', yMin: 0, yMax: 21, timeFmt: 'dm' });
  const rows = all.slice(-60).reverse();
  $('historyTable').innerHTML = rows.length ? `<table class="list"><tr><th>Giorno</th><th>Rec.</th><th>Sforzo</th><th>Sonno</th><th>HRV</th><th>FC rip.</th></tr>${rows.map((x) =>
    `<tr><td>${x.day.slice(5).split('-').reverse().join('/')}${x._src === 'whoop' ? ' <span class="muted">W</span>' : ''}</td><td class="n" style="color:${recoveryColor(x.recovery)}">${r0(x.recovery)}</td><td class="n">${r1(x.strain)}</td><td class="n">${hm(sleepMin(x))}</td><td class="n">${r0(x.hrv)}</td><td class="n">${r0(x.rhr)}</td></tr>`).join('')}</table>
    ${rows.some((x) => x._src === 'whoop') ? '<p class="muted small">W = giorno dallo storico WHOOP importato</p>' : ''}` : '<p class="muted small">Nessun dato</p>';
}

// ── Biological age ───────────────────────────────────────────────────────
async function renderAge() {
  const days = (await db.getDays()).sort((a, b) => a.day.localeCompare(b.day));
  const r = biologicalAge(days, profile);
  if (r.status === 'profile') {
    $('ageHero').innerHTML = `<p>Per calcolare l'età biologica inserisci anno di nascita e sesso nel Profilo.</p><button class="btn primary" onclick="document.getElementById('btnProfile').click()">Apri il profilo</button>`;
    $('ageFactors').innerHTML = ''; $('ageTrend').innerHTML = '';
    return;
  }
  if (r.status === 'calibrating') {
    $('ageHero').innerHTML = `<div class="muted small">Età anagrafica ${r.age}</div><div class="big">--</div><p class="muted small">In calibrazione: servono almeno 7 notti con il bracciale (ora ${r.have}).</p>`;
    $('ageFactors').innerHTML = '<p class="muted small">I fattori compariranno dopo la calibrazione.</p>';
    $('ageTrend').innerHTML = '';
    return;
  }
  const younger = r.delta < 0;
  $('ageHero').innerHTML = `<div class="muted small">La tua età biologica stimata</div>
    <div class="big">${r1(r.bioAge)}</div>
    <div class="delta" style="background:${younger ? 'color-mix(in srgb, var(--rec-high) 14%, transparent)' : 'color-mix(in srgb, var(--rec-low) 12%, transparent)'};color:${younger ? 'var(--rec-high)' : 'var(--rec-low)'}">
      ${Math.abs(r.delta) < 0.5 ? 'In linea con la tua età' : `${r1(Math.abs(r.delta))} anni ${younger ? 'più giovane' : 'più vecchio'} della tua età (${r.age})`}</div>
    <p class="muted small">Basata sugli ultimi ${r.days} giorni.</p>`;
  $('ageFactors').innerHTML = r.factors.map((f) => {
    const y = f.years;
    const cls = y < -0.05 ? 'good' : y > 0.05 ? 'bad' : 'muted';
    const txt = Math.abs(y) < 0.05 ? '±0 anni' : `${y > 0 ? '+' : '−'}${r1(Math.abs(y))} anni`;
    return `<div class="factor"><span>${f.label}</span><span class="yrs ${cls}">${txt}</span><span class="meta">${f.value} · ${f.ref}${f.note ? ` · ${f.note}` : ''}</span></div>`;
  }).join('') + '<p class="muted small" style="margin-top:8px">Verde = ti ringiovanisce, rosso = ti invecchia. La forma cardiovascolare è la base del calcolo.</p>';
  const s = bioAgeSeries(days, profile, 90).map((x) => ({ t: new Date(x.day + 'T12:00:00').getTime() / 1000, v: x.v }));
  const vals = s.map((x) => x.v).filter((v) => v != null);
  line($('ageTrend'), s, { color: 'var(--accent)', timeFmt: 'dm', yMin: Math.floor(Math.min(...vals, r.age) - 2), yMax: Math.ceil(Math.max(...vals, r.age) + 2) });
}

// ── Profile ──────────────────────────────────────────────────────────────
function fillProfile() {
  $('pBirth').value = profile.birthYear ?? '';
  $('pSex').value = profile.sex ?? 'm';
  $('pWeight').value = profile.weightKg ?? '';
  $('pHeight').value = profile.heightCm ?? '';
  $('pMaxHr').value = profile.maxHr ?? '';
  $('pSleepGoal').value = profile.sleepGoalH ?? '';
}
$('btnSaveProfile').addEventListener('click', async () => {
  const n = (id) => { const v = parseFloat($(id).value); return Number.isFinite(v) ? v : null; };
  profile = { ...profile, birthYear: n('pBirth'), sex: $('pSex').value, weightKg: n('pWeight'), heightCm: n('pHeight'), maxHr: n('pMaxHr'), sleepGoalH: n('pSleepGoal') };
  await db.setMeta('profile', profile);
  await db.setMeta('computedThrough', null);
  await recomputeRecent();
  alert('Profilo salvato');
});

$('csvInput').addEventListener('change', async (e) => {
  const files = [];
  try {
    for (const f of e.target.files) {
      if (/\.zip$/i.test(f.name)) files.push(...(await readZip(f, (nm) => /\.csv$/i.test(nm))));
      else files.push({ name: f.name, text: await f.text() });
    }
    const { rows, report } = importFiles(files);
    await db.putImported(rows);
    $('importReport').innerHTML = `${report.join('<br>')}<br><b>${rows.length} giorni importati</b>${rows.length ? ` (${rows[0].day} → ${rows[rows.length - 1].day})` : ''}`;
  } catch (err) { $('importReport').textContent = `Errore: ${err.message}`; }
  e.target.value = '';
});

$('btnExport').addEventListener('click', async () => {
  const data = await db.exportAll();
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([JSON.stringify(data)], { type: 'application/json' }));
  a.download = `polso-backup-${todayKey()}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  await db.setMeta('lastBackup', Date.now());
  renderBackupInfo();
});
$('restoreInput').addEventListener('change', async (e) => {
  const f = e.target.files[0];
  if (!f) return;
  try {
    await db.importAll(JSON.parse(await f.text()));
    profile = { ...DEFAULT_PROFILE, ...(await db.getMeta('profile', {})) };
    fillProfile();
    await db.setMeta('computedThrough', null);
    await recomputeRecent();
    alert('Backup ripristinato');
  } catch (err) { alert(`Errore: ${err.message}`); }
  e.target.value = '';
});
async function renderBackupInfo() {
  const last = await db.getMeta('lastBackup');
  const hours = await db.countHours();
  $('backupInfo').textContent = `${hours} ore di dati salvate. ${last ? `Ultimo backup: ${new Date(last).toLocaleDateString('it-IT')}` : 'Nessun backup ancora.'}`;
}
$('btnWipe').addEventListener('click', async () => {
  if (!confirm('Cancellare definitivamente tutti i dati salvati in questo browser? Non si può annullare.')) return;
  await db.wipeAll();
  location.reload();
});

// If today has nothing yet (not synced this morning), open the latest day with data.
async function jumpToLatest() {
  const all = await mergedDays();
  if (!all.length || all.some((d) => d.day === todayKey())) return;
  current = all[all.length - 1].day;
}

// ── Boot ─────────────────────────────────────────────────────────────────
(async function boot() {
  $('log').textContent = logLines.join('\n');
  log('— Pagina aperta —');
  if (navigator.storage?.persist) navigator.storage.persist().catch(() => {});
  profile = { ...DEFAULT_PROFILE, ...(await db.getMeta('profile', {})) };
  $('autoSync').checked = await db.getMeta('autoSync', true);
  fillProfile();
  renderSupport();
  renderBandStats();
  renderBackupInfo();
  renderChecks();
  await jumpToLatest();
  await renderToday();
  const range = await db.sampleRange();
  const through = await db.getMeta('computedThrough');
  if (range && (!through || through < localDay(new Date(range.to * 1000)))) {
    await recomputeRecent();
    await jumpToLatest();
    render();
  }
  autoConnect();
})();
