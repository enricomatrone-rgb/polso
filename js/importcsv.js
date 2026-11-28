// Polso — import of the CSV files from the official WHOOP data export.
// Columns are matched by keywords, so small header differences between
// export versions do not break the import. Unknown columns are ignored.

export function parseCsv(text) {
  const rows = [];
  let row = [], cell = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; }
      else cell += c;
    } else if (c === '"') q = true;
    else if (c === ',') { row.push(cell); cell = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(cell); cell = '';
      if (row.some((x) => x !== '')) rows.push(row);
      row = [];
    } else cell += c;
  }
  row.push(cell);
  if (row.some((x) => x !== '')) rows.push(row);
  if (!rows.length) return [];
  const head = rows[0].map((h) => h.replace(/^﻿/, '').trim());
  return rows.slice(1).map((r) => Object.fromEntries(head.map((h, i) => [h, (r[i] ?? '').trim()])));
}

// field -> list of keyword groups; a header matches when it contains every
// keyword of one group (case-insensitive).
const FIELDS = {
  cycleStart: [['cycle start']],
  sleepOnset: [['sleep onset']],
  wakeOnset: [['wake onset']],
  recovery: [['recovery score']],
  rhr: [['resting heart rate']],
  hrv: [['heart rate variability']],
  skinTemp: [['skin temp']],
  spo2: [['blood oxygen']],
  strain: [['day strain']],
  kcal: [['energy burned']],
  maxHr: [['max hr']],
  avgHr: [['average hr']],
  sleepPerformance: [['sleep performance']],
  respRate: [['respiratory rate']],
  asleepMin: [['asleep duration']],
  inBedMin: [['in bed duration']],
  lightMin: [['light sleep duration']],
  deepMin: [['deep', 'duration']],
  remMin: [['rem duration']],
  awakeMin: [['awake duration']],
  sleepNeedMin: [['sleep need']],
  sleepDebtMin: [['sleep debt']],
  sleepEfficiency: [['sleep efficiency']],
  sleepConsistency: [['sleep consistency']],
  nap: [['nap']],
  workoutStart: [['workout start']],
  activity: [['activity name']],
  activityStrain: [['activity strain']],
  durationMin: [['duration (min)']],
};

function mapHeaders(headers) {
  const map = {};
  for (const [field, groups] of Object.entries(FIELDS)) {
    const h = headers.find((hd) => groups.some((g) => g.every((k) => hd.toLowerCase().includes(k))));
    if (h) map[field] = h;
  }
  return map;
}

const num = (v) => {
  if (v === undefined || v === null || v === '') return null;
  const n = Number(String(v).replace('%', '').replace(',', '.'));
  return Number.isFinite(n) ? n : null;
};

// WHOOP export times look like "2024-03-05 23:41:12" in local time.
const dayOf = (s) => (s && /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : null);


// Turns a set of export files into one row per day.
// The day of a cycle is the morning it ends in (wake day), like the app shows it.
export function importFiles(files) {
  const days = new Map();
  const get = (day) => { if (!days.has(day)) days.set(day, { day, source: 'whoop-export', workouts: [] }); return days.get(day); };
  const report = [];

  for (const { name, text } of files) {
    const rows = parseCsv(text);
    if (!rows.length) { report.push(`${name}: vuoto`); continue; }
    const m = mapHeaders(Object.keys(rows[0]));
    const lower = name.toLowerCase();
    let used = 0;

    if (lower.includes('workout')) {
      for (const r of rows) {
        const d = dayOf(r[m.workoutStart]);
        if (!d) continue;
        get(d).workouts.push({
          start: r[m.workoutStart], activity: r[m.activity] || 'Attività',
          strain: num(r[m.activityStrain]), durationMin: num(r[m.durationMin]),
          kcal: num(r[m.kcal]), avgHr: num(r[m.avgHr]), maxHr: num(r[m.maxHr]),
        });
        used++;
      }
    } else if (lower.includes('journal')) {
      report.push(`${name}: diario non importato`);
      continue;
    } else {
      // physiological_cycles.csv and sleeps.csv share the sleep columns.
      for (const r of rows) {
        if (m.nap && /true/i.test(r[m.nap])) continue;
        // A WHOOP cycle starts when you wake up: its recovery comes from the
        // night before, its strain from that day. Key the row by cycle start.
        const d = dayOf(r[m.cycleStart]) || dayOf(r[m.wakeOnset]);
        if (!d) continue;
        const row = get(d);
        for (const f of Object.keys(FIELDS)) {
          if (!m[f] || ['cycleStart', 'workoutStart', 'activity', 'nap', 'durationMin', 'activityStrain'].includes(f)) continue;
          if (f === 'sleepOnset' || f === 'wakeOnset') { if (r[m[f]]) row[f] = r[m[f]]; continue; }
          const v = num(r[m[f]]);
          if (v !== null) row[f] = v;
        }
        used++;
      }
    }
    report.push(`${name}: ${used} righe importate`);
  }
  return { rows: [...days.values()].sort((a, b) => a.day.localeCompare(b.day)), report };
}
