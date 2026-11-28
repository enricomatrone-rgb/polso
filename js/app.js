// Polso — screens and wiring.
import * as db from './db.js';
import { Strap, bluetoothAvailable } from './ble.js';
import { computeDay, DEFAULT_PROFILE } from './metrics.js';
import { importFiles } from './importcsv.js';
import { readZip } from './unzip.js';
import { ring, line, hypnogram, recoveryColor } from './charts.js';

const $ = (id) => document.getElementById(id);
const fmtDay = (d) => d.toISOString().slice(0, 10);
const localDay = (date) => { const d = new Date(date); d.setMinutes(d.getMinutes() - d.getTimezoneOffset()); return fmtDay(d); };
const todayKey = () => localDay(new Date());
const shiftDay = (key, n) => { const d = new Date(key + 'T12:00:00'); d.setDate(d.getDate() + n); return localDay(d); };
const hm = (min) => (min == null ? '--' : `${Math.floor(min / 60)}h ${String(Math.round(min % 60)).padStart(2, '0')}m`);
const r0 = (v) => (v == null || !Number.isFinite(v) ? '--' : Math.round(v));
const r1 = (v) => (v == null || !Number.isFinite(v) ? '--' : (Math.round(v * 10) / 10).toLocaleString('it-IT'));

let profile = { ...DEFAULT_PROFILE };
let current = todayKey();
const logLines = [];

function log(msg) {
  const line = `${new Date().toLocaleTimeString()}  ${msg}`;
  logLines.push(line);
  if (logLines.length > 400) logLines.shift();
  $('log').textContent = logLines.join('\n');
  $('log').scrollTop = 1e9;
}

// ── Tabs ─────────────────────────────────────────────────────────────────
document.querySelectorAll('nav.tabs button').forEach((b) => b.addEventListener('click', () => {
  document.querySelectorAll('nav.tabs button').forEach((x) => x.classList.toggle('active', x === b));
  document.querySelectorAll('section.view').forEach((s) => s.classList.toggle('active', s.id === `view-${b.dataset.view}`));
  window.scrollTo(0, 0);
  if (b.dataset.view === 'trends') renderTrends();
  if (b.dataset.view === 'sleep') renderSleep();
}));

// ── Status pill ──────────────────────────────────────────────────────────
function setStatus(state, text) {
  const el = $('status');
  el.className = 'status-pill' + (state === 'on' ? ' on' : state === 'busy' ? ' busy' : '');
  el.querySelector('.t').textContent = text;
}

// ── Strap ────────────────────────────────────────────────────────────────
const strap = new Strap({ store: (samples) => db.addSamples(samples), log });

strap.addEventListener('status', (e) => {
  const s = e.detail.state;
  const on = s === 'connected';
  $('btnConnect').disabled = on || s === 'connecting';
  $('btnSync').disabled = !on;
  $('btnDisconnect').disabled = !on;
  $('btnLive').disabled = !on;
  if (s === 'connecting') setStatus('busy', 'Collegamento…');
  else if (on) setStatus('on', 'Collegato');
  else { setStatus('', 'Non collegato'); $('btnLive').textContent = 'Avvia'; }
});

strap.addEventListener('info', (e) => renderBandStats(e.detail));

strap.addEventListener('sync', async (e) => {
  const d = e.detail;
  if (d.phase === 'start') {
    setStatus('busy', 'Scarico dati…');
    $('syncText').textContent = 'Scarico dei dati in corso: tieni il bracciale vicino e questa pagina aperta.';
    $('btnSync').disabled = true;
  } else if (d.phase === 'progress') {
    if (d.pct != null) $('syncBar').style.width = `${d.pct.toFixed(0)}%`;
    const when = d.lastTs ? new Date(d.lastTs * 1000).toLocaleString('it-IT') : '';
    $('syncText').textContent = `Salvati ${d.saved.toLocaleString('it-IT')} secondi di dati${when ? ` · arrivato a ${when}` : ''}`;
  } else if (d.phase === 'done') {
    setStatus(strap.connected ? 'on' : '', strap.connected ? 'Collegato' : 'Non collegato');
    $('btnSync').disabled = !strap.connected;
    $('syncBar').style.width = d.error ? $('syncBar').style.width : '100%';
    $('syncText').textContent = d.error ? `Interrotto: ${d.error}` : `Fatto. ${d.saved.toLocaleString('it-IT')} secondi nuovi salvati.`;
    await db.setMeta('lastSync', Date.now());
    await recomputeRecent(d.lastTs);
    renderToday();
  }
});

let liveSeries = [];
strap.addEventListener('live', (e) => {
  const { hr } = e.detail;
  if (!hr) { $('liveHr').innerHTML = '--<small> bpm</small>'; return; }
  $('liveHr').innerHTML = `${hr}<small> bpm</small>`;
  liveSeries.push({ t: Math.floor(Date.now() / 1000), v: hr });
  if (liveSeries.length > 300) liveSeries.shift();
  line($('liveChart'), liveSeries, { color: 'var(--hr)', height: 110 });
});

$('btnConnect').addEventListener('click', async () => {
  try { await strap.connect(); }
  catch (err) {
    log(`Errore: ${err.message}`);
    setStatus('', 'Non collegato');
    $('btnConnect').disabled = false;
    if (err.name !== 'NotFoundError') alert(err.message);
  }
});
$('btnSync').addEventListener('click', () => strap.syncHistory().catch((err) => log(`Errore: ${err.message}`)));
$('btnDisconnect').addEventListener('click', () => strap.disconnect());
$('btnLive').addEventListener('click', async () => {
  try {
    const on = !strap.liveOn;
    await strap.setLive(on);
    $('btnLive').textContent = on ? 'Ferma' : 'Avvia';
    if (on) liveSeries = [];
  } catch (err) { alert(err.message); }
});
$('btnCopyLog').addEventListener('click', () => navigator.clipboard?.writeText(logLines.join('\n')).then(() => alert('Registro copiato')));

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
    <p class="note">Su iPhone installa <b>Bluefy – Web BLE Browser</b> dall'App Store e apri questo indirizzo lì dentro. Su Mac, Windows o Android usa Chrome o Edge.</p>
    <p class="note">Puoi comunque consultare i dati già salvati e importare lo storico.</p>`;
}

// ── Day computation ──────────────────────────────────────────────────────
// A "day" runs from 12:00 of the previous day to 12:00 of the key day for sleep,
// and 00:00–24:00 local for strain, so we fetch noon-to-midnight+.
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

async function getDayData(key) {
  const days = await db.getDays();
  const d = days.find((x) => x.day === key);
  const imp = (await db.getImported()).find((x) => x.day === key);
  return { d, imp };
}

// ── Today ────────────────────────────────────────────────────────────────
async function renderToday() {
  const key = current;
  $('dayLabel').textContent = key === todayKey() ? 'Oggi' : new Date(key + 'T12:00:00').toLocaleDateString('it-IT', { weekday: 'long', day: 'numeric', month: 'long' });
  $('nextDay').disabled = key >= todayKey();
  const { d, imp } = await getDayData(key);
  const src = d || imp || {};
  const rec = d?.recovery ?? imp?.recovery ?? null;
  const strain = d?.strain ?? imp?.strain ?? null;
  const sleepPerf = d?.sleep?.performance ?? imp?.sleepPerformance ?? null;

  ring($('ringRecovery'), { value: rec, max: 100, color: recoveryColor(rec), text: rec == null ? '--' : `${r0(rec)}%`, sub: d?.recoveryNote || '' });
  ring($('ringStrain'), { value: strain, max: 21, color: 'var(--strain)', text: r1(strain) });
  ring($('ringSleep'), { value: sleepPerf, max: 100, color: 'var(--sleep)', text: sleepPerf == null ? '--' : `${r0(sleepPerf)}%` });

  const stats = [
    ['HRV', r0(d?.hrv ?? imp?.hrv), 'ms'],
    ['Battito a riposo', r0(d?.rhr ?? imp?.rhr), 'bpm'],
    ['Respirazione', r1(d?.resp ?? imp?.respRate), 'atti/min'],
    ['Sonno', hm(d?.sleep?.asleepMin ?? imp?.asleepMin), ''],
    ['Calorie', r0(d?.kcal ?? imp?.kcal), 'kcal'],
    ['Battito medio / max', `${r0(d?.avgHr ?? imp?.avgHr)} / ${r0(d?.maxHr ?? imp?.maxHr)}`, 'bpm'],
  ];
  if (imp?.spo2 != null && !d) stats.push(['SpO2 (WHOOP)', r1(imp.spo2), '%']);
  if (imp?.skinTemp != null && !d) stats.push(['Temp. pelle (WHOOP)', r1(imp.skinTemp), '°C']);
  if (d?.spo2Rel != null) stats.push(['Ossigenazione (relativa)', d.spo2Rel > 0 ? `+${r1(d.spo2Rel)}` : r1(d.spo2Rel), '% vs media']);
  $('todayStats').innerHTML = stats.map(([k, v, u]) => `<div class="stat"><div class="k">${k}</div><div class="v">${v}<small>${u}</small></div></div>`).join('');

  if (d?.hrSeries?.length) line($('dayHrChart'), d.hrSeries, { color: 'var(--hr)', height: 150 });
  else $('dayHrChart').innerHTML = `<p class="note">${imp ? 'Giorno importato dallo storico WHOOP: niente dettaglio minuto per minuto.' : 'Nessun dato per questo giorno. Collega il bracciale e scarica i dati.'}</p>`;

  const notes = [];
  if (d?.notes?.length) notes.push(...d.notes);
  if (!d && !imp) notes.push('Nessun dato per questo giorno.');
  if (imp && !d) notes.push('Valori dallo storico ufficiale WHOOP importato.');
  const last = await db.getMeta('lastSync');
  if (last) notes.push(`Ultimo scarico dati: ${new Date(last).toLocaleString('it-IT')}`);
  $('todayNotes').innerHTML = `<h2>Note</h2>${notes.map((n) => `<p class="note">${n}</p>`).join('')}`;
}

$('prevDay').addEventListener('click', () => { current = shiftDay(current, -1); renderToday(); });
$('nextDay').addEventListener('click', () => { if (current < todayKey()) { current = shiftDay(current, 1); renderToday(); } });

// ── Sleep ────────────────────────────────────────────────────────────────
async function renderSleep() {
  const { d, imp } = await getDayData(current);
  const s = d?.sleep;
  hypnogram($('hypnogram'), s?.segments);
  const g = (k, imk) => s?.[k] ?? imp?.[imk];
  const items = [
    ['Addormentato', s?.start ? new Date(s.start * 1000).toLocaleTimeString('it-IT', { hour: '2-digit', minute: '2-digit' }) : imp?.sleepOnset?.slice(11, 16) || '--'],
    ['Sveglia', s?.end ? new Date(s.end * 1000).toLocaleTimeString('it-IT', { hour: '2-digit', minute: '2-digit' }) : imp?.wakeOnset?.slice(11, 16) || '--'],
    ['Tempo a letto', hm(g('inBedMin', 'inBedMin'))],
    ['Dormito', hm(g('asleepMin', 'asleepMin'))],
    ['Profondo', hm(g('deepMin', 'deepMin'))],
    ['REM', hm(g('remMin', 'remMin'))],
    ['Leggero', hm(g('lightMin', 'lightMin'))],
    ['Sveglio', hm(g('awakeMin', 'awakeMin'))],
    ['Efficienza', `${r0(g('efficiency', 'sleepEfficiency'))}%`],
    ['Bisogno di sonno', hm(g('needMin', 'sleepNeedMin'))],
    ['Risvegli', r0(s?.disturbances)],
    ['Regolarità', `${r0(g('consistency', 'sleepConsistency'))}%`],
  ];
  $('sleepStats').innerHTML = items.map(([k, v]) => `<div class="stat"><div class="k">${k}</div><div class="v" style="font-size:18px">${v}</div></div>`).join('');
  const series = await trendSeries(14, (x) => (x.sleep?.asleepMin ?? x.asleepMin) != null ? (x.sleep?.asleepMin ?? x.asleepMin) / 60 : null);
  line($('sleepTrend'), series, { color: 'var(--sleep)', bars: true, yMin: 0, unit: 'h', timeFmt: 'dm', height: 130 });
}

// ── Trends ───────────────────────────────────────────────────────────────
async function mergedDays() {
  const days = await db.getDays();
  const imp = await db.getImported();
  const map = new Map(imp.map((r) => [r.day, { ...r, _src: 'whoop' }]));
  for (const d of days) map.set(d.day, { ...(map.get(d.day) || {}), ...d, _src: 'polso' });
  return [...map.values()].sort((a, b) => a.day.localeCompare(b.day));
}

async function trendSeries(n, pick) {
  const all = await mergedDays();
  const end = todayKey();
  const start = shiftDay(end, -(n - 1));
  const byDay = new Map(all.map((d) => [d.day, d]));
  const out = [];
  for (let k = start; k <= end; k = shiftDay(k, 1)) {
    const d = byDay.get(k);
    out.push({ t: new Date(k + 'T12:00:00').getTime() / 1000, v: d ? pick(d) : null });
  }
  return out;
}

async function renderTrends() {
  const N = 30;
  line($('trendRecovery'), await trendSeries(N, (d) => d.recovery), { bars: true, color: recoveryColor, yMin: 0, yMax: 100, timeFmt: 'dm' });
  line($('trendHrv'), await trendSeries(N, (d) => d.hrv), { color: 'var(--accent)', timeFmt: 'dm' });
  line($('trendRhr'), await trendSeries(N, (d) => d.rhr), { color: 'var(--hr)', timeFmt: 'dm' });
  line($('trendStrain'), await trendSeries(N, (d) => d.strain), { bars: true, color: 'var(--strain)', yMin: 0, yMax: 21, timeFmt: 'dm' });
  line($('trendResp'), await trendSeries(N, (d) => d.resp ?? d.respRate), { color: 'var(--sleep)', timeFmt: 'dm' });
  const all = (await mergedDays()).slice(-60).reverse();
  $('historyTable').innerHTML = all.length ? `<table class="list"><tr><th>Giorno</th><th>Rec.</th><th>Sforzo</th><th>Sonno</th><th>HRV</th><th>FC rip.</th></tr>${all.map((d) =>
    `<tr><td>${d.day}${d._src === 'whoop' ? ' <span class="note">W</span>' : ''}</td><td class="n" style="color:${recoveryColor(d.recovery)}">${r0(d.recovery)}</td><td class="n">${r1(d.strain)}</td><td class="n">${hm(d.sleep?.asleepMin ?? d.asleepMin)}</td><td class="n">${r0(d.hrv)}</td><td class="n">${r0(d.rhr)}</td></tr>`).join('')}</table>
    <p class="note">W = giorno dallo storico WHOOP importato</p>` : '<p class="note">Nessun dato</p>';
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
  renderToday();
  alert('Profilo salvato');
});

// ── Import WHOOP export ──────────────────────────────────────────────────
$('csvInput').addEventListener('change', async (e) => {
  const files = [];
  try {
    for (const f of e.target.files) {
      if (/\.zip$/i.test(f.name)) files.push(...(await readZip(f, (n) => /\.csv$/i.test(n))));
      else files.push({ name: f.name, text: await f.text() });
    }
    const { rows, report } = importFiles(files);
    await db.putImported(rows);
    $('importReport').innerHTML = `${report.join('<br>')}<br><b>${rows.length} giorni importati</b>${rows.length ? ` (${rows[0].day} → ${rows[rows.length - 1].day})` : ''}`;
    renderToday();
  } catch (err) {
    $('importReport').textContent = `Errore: ${err.message}`;
  }
  e.target.value = '';
});

// ── Backup ───────────────────────────────────────────────────────────────
$('btnExport').addEventListener('click', async () => {
  const data = await db.exportAll();
  const blob = new Blob([JSON.stringify(data)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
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
    renderToday();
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

// ── Boot ─────────────────────────────────────────────────────────────────
(async function boot() {
  if (navigator.storage?.persist) navigator.storage.persist().catch(() => {});
  profile = { ...DEFAULT_PROFILE, ...(await db.getMeta('profile', {})) };
  fillProfile();
  renderSupport();
  renderBandStats();
  renderBackupInfo();
  await renderToday();
  // Recompute days not computed yet (e.g. after a restore or an interrupted sync).
  const range = await db.sampleRange();
  const through = await db.getMeta('computedThrough');
  if (range && (!through || through < localDay(new Date(range.to * 1000)))) {
    await recomputeRecent();
    await renderToday();
  }
})();
