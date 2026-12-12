// Polso — daily metrics from 1 Hz strap samples.
// Algorithms follow OpenStrap analytics/edge (AGPL-3.0), simplified for the browser.
// All scores are estimates from public formulas, not WHOOP's proprietary ones.

export const DEFAULT_PROFILE = { birthYear: null, sex: 'm', weightKg: null, heightCm: null, maxHr: null, sleepGoalH: 8 };

// ── small stats helpers ───────────────────────────────────────────────────
const sum = (a) => a.reduce((s, x) => s + x, 0);
const mean = (a) => (a.length ? sum(a) / a.length : null);
function quantile(a, q) {
  if (!a.length) return null;
  const s = [...a].sort((x, y) => x - y);
  const p = (s.length - 1) * q, lo = Math.floor(p), hi = Math.ceil(p);
  return s[lo] + (s[hi] - s[lo]) * (p - lo);
}
const median = (a) => quantile(a, 0.5);
const mad = (a) => { const m = median(a); return m == null ? null : median(a.map((x) => Math.abs(x - m))); };
const sd = (a) => { if (a.length < 2) return 0; const m = mean(a); return Math.sqrt(sum(a.map((x) => (x - m) ** 2)) / (a.length - 1)); };
const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
const robustZ = (x, arr) => {
  const m = median(arr), d = mad(arr);
  if (d && d > 0) return (x - m) / (1.4826 * d);
  const s = sd(arr);
  return s > 0 ? (x - mean(arr)) / s : null;
};

const localMidnight = (key) => new Date(key + 'T00:00:00').getTime() / 1000;
const hourOf = (ts) => { const d = new Date(ts * 1000); return d.getHours() + d.getMinutes() / 60; };
const ageOf = (p) => (p.birthYear ? new Date().getFullYear() - p.birthYear : null);
export const hrMaxOf = (p) => p.maxHr || (ageOf(p) ? Math.round(208 - 0.7 * ageOf(p)) : null);

// ── SLEEP DETECTION ───────────────────────────────────────────────────────
function stillFlags(s) {
  const n = s.length;
  const still = new Uint8Array(n);
  for (let i = 1; i < n; i++) {
    if (s[i].ts - s[i - 1].ts > 2) continue;
    const d = Math.hypot(s[i].ax - s[i - 1].ax, s[i].ay - s[i - 1].ay, s[i].az - s[i - 1].az);
    if (d < 0.01) still[i] = 1;
  }
  // ≥70 % still within a centred 15-min window.
  const pre = new Uint32Array(n + 1);
  for (let i = 0; i < n; i++) pre[i + 1] = pre[i] + still[i];
  const flag = new Uint8Array(n);
  let lo = 0, hi = 0;
  for (let i = 0; i < n; i++) {
    while (s[lo].ts < s[i].ts - 450) lo++;
    while (hi < n && s[hi].ts <= s[i].ts + 450) hi++;
    const cnt = hi - lo;
    flag[i] = cnt > 0 && (pre[hi] - pre[lo]) / cnt >= 0.7 ? 1 : 0;
  }
  return flag;
}

function runsOf(s, flag) {
  const runs = [];
  let cur = null;
  for (let i = 0; i < s.length; i++) {
    const gap = i > 0 ? s[i].ts - s[i - 1].ts : 0;
    if (!cur || flag[i] !== cur.f || gap > 1200) {
      if (cur) runs.push(cur);
      cur = { f: flag[i], i0: i, i1: i, start: s[i].ts, end: s[i].ts };
    } else { cur.i1 = i; cur.end = s[i].ts; }
  }
  if (cur) runs.push(cur);
  return runs;
}

function mergeShortRuns(runs) {
  // Flip runs < 15 min that sit between two runs of the opposite flag (gaps ≤ 20 min), then join.
  for (let k = 1; k < runs.length - 1; k++) {
    const r = runs[k], a = runs[k - 1], b = runs[k + 1];
    if (r.end - r.start < 900 && a.f === b.f && a.f !== r.f && r.start - a.end <= 1200 && b.start - r.end <= 1200) r.f = a.f;
  }
  const out = [];
  for (const r of runs) {
    const last = out[out.length - 1];
    if (last && last.f === r.f && r.start - last.end <= 1200) { last.i1 = r.i1; last.end = r.end; }
    else out.push({ ...r });
  }
  return out;
}

function detectSleep(s, habitualMid) {
  if (s.length < 600) return null;
  const hrAll = s.filter((x) => x.hr > 0).map((x) => x.hr);
  const sliceMedHr = median(hrAll);
  const runs = mergeShortRuns(runsOf(s, stillFlags(s)));
  const cands = [];
  for (const r of runs) {
    if (r.f !== 1) continue;
    const dur = r.end - r.start;
    if (dur <= 3600 || dur > 16 * 3600) continue;
    const seg = s.slice(r.i0, r.i1 + 1);
    const hrs = seg.filter((x) => x.hr > 0).map((x) => x.hr);
    if (hrs.length >= 30 && sliceMedHr && mean(hrs) > 1.05 * sliceMedHr) continue;
    if (1 - hrs.length / seg.length >= 0.5) continue;
    const centre = hourOf((r.start + r.end) / 2);
    if (centre >= 11 && centre < 20) {
      if (dur < 5400) continue;
      const rest = minRollingMean(seg, 300);
      if (!rest || !sliceMedHr || rest > 0.95 * sliceMedHr) continue;
    }
    cands.push({ start: r.start, end: r.end });
  }
  // Bridge into groups.
  const groups = [];
  for (const c of cands) {
    const g = groups[groups.length - 1];
    const overnight = (t) => { const h = hourOf(t); return h >= 20 || h < 4; };
    const maxGap = g && (overnight(g.start) || overnight(c.start)) ? 5400 : 3600;
    if (g && c.start - g.end < maxGap) g.end = c.end;
    else groups.push({ ...c });
  }
  // Pick the main group.
  const target = habitualMid ?? 3.5;
  let best = null, bestScore = -1;
  for (const g of groups) {
    let mid = hourOf((g.start + g.end) / 2);
    let diff = Math.abs(mid - target); diff = Math.min(diff, 24 - diff);
    const bonus = diff <= 2 ? 90 : diff >= 5 ? 0 : 90 * (1 - (diff - 2) / 3);
    const score = (g.end - g.start) / 60 + bonus;
    if (score > bestScore) { bestScore = score; best = g; }
  }
  if (best && best.end - best.start >= 3 * 3600) return { ...best, method: 'movimento' };
  return hrFallback(s);
}

function minRollingMean(seg, win) {
  let best = null, lo = 0, acc = 0, cnt = 0;
  const v = seg.filter((x) => x.hr > 0);
  for (let i = 0; i < v.length; i++) {
    acc += v[i].hr; cnt++;
    while (v[lo].ts < v[i].ts - win) { acc -= v[lo].hr; cnt--; lo++; }
    if (v[i].ts - v[lo].ts >= win * 0.9) { const m = acc / cnt; if (best == null || m < best) best = m; }
  }
  return best;
}

function perMinute(s, from = -Infinity, to = Infinity) {
  const m = new Map();
  for (const x of s) {
    if (x.ts < from || x.ts >= to || !x.hr) continue;
    const k = x.ts - (x.ts % 60);
    const e = m.get(k) || { t: k, sum: 0, n: 0 };
    e.sum += x.hr; e.n++;
    m.set(k, e);
  }
  return [...m.values()].sort((a, b) => a.t - b.t).map((e) => ({ t: e.t, hr: e.sum / e.n, n: e.n }));
}

function hrFallback(s) {
  const day = s.filter((x) => x.hr > 0 && hourOf(x.ts) >= 9 && hourOf(x.ts) < 21).map((x) => x.hr);
  const night = s.filter((x) => x.hr > 0).map((x) => x.hr);
  const thr = day.length > 600 ? 0.9 * median(day) : quantile(night, 0.3);
  if (!thr) return null;
  const mins = perMinute(s);
  const med5 = mins.map((m, i) => median(mins.slice(Math.max(0, i - 2), i + 3).map((x) => x.hr)));
  let best = null, cur = null, riseStart = null;
  for (let i = 0; i < mins.length; i++) {
    const gap = i ? mins[i].t - mins[i - 1].t : 0;
    if (cur && gap > 300) { cur = null; riseStart = null; }
    if (med5[i] < thr) {
      if (!cur) cur = { start: mins[i].t, end: mins[i].t };
      cur.end = mins[i].t + 60; riseStart = null;
      if (!best || cur.end - cur.start > best.end - best.start) best = { ...cur };
    } else if (cur) {
      if (riseStart == null) riseStart = mins[i].t;
      if (mins[i].t - riseStart >= 1800) { cur = null; riseStart = null; }
    }
  }
  return best && best.end - best.start >= 7200 ? { ...best, method: 'battito' } : null;
}

// ── RR beats ──────────────────────────────────────────────────────────────
function beatsIn(s, from, to) {
  const out = [];
  for (const x of s) {
    if (x.ts < from || x.ts >= to || !x.rr?.length) continue;
    let t = x.ts;
    for (const rr of x.rr) { t += rr / 1000; out.push({ t, rr }); }
  }
  return out;
}

// ── SLEEP STAGING (30-s epochs, cardio-autonomic, no ML) ─────────────────
function stageSleep(s, win) {
  const E = 30, n = Math.ceil((win.end - win.start) / E);
  const ep = Array.from({ length: n }, (_, i) => ({ t: win.start + i * E, hr: [], mot: [], obs: false }));
  let prev = null;
  for (const x of s) {
    if (x.ts < win.start || x.ts >= win.end) continue;
    const e = ep[Math.floor((x.ts - win.start) / E)];
    if (x.hr > 0) { e.hr.push(x.hr); e.obs = true; }
    if (prev && x.ts - prev.ts <= 2) e.mot.push(Math.hypot(x.ax - prev.ax, x.ay - prev.ay, x.az - prev.az));
    prev = x;
  }
  const beats = beatsIn(s, win.start, win.end);
  // RR features per epoch: Rk (±90 s), SDNN (±150 s).
  let a = 0, b = 0, c = 0, d = 0;
  for (const e of ep) {
    const mid = e.t + 15;
    while (a < beats.length && beats[a].t < mid - 90) a++;
    while (b < beats.length && beats[b].t <= mid + 90) b++;
    while (c < beats.length && beats[c].t < mid - 150) c++;
    while (d < beats.length && beats[d].t <= mid + 150) d++;
    if (b - a >= 10) {
      let acc = 0;
      for (let k = a + 1; k < b; k++) acc += Math.abs(60000 / beats[k].rr - 60000 / beats[k - 1].rr);
      e.rk = acc / (b - a - 1);
    }
    if (d - c >= 20) e.sdnn = sd(beats.slice(c, d).map((x) => x.rr));
    e.hrMean = mean(e.hr);
    e.hrSd = e.hr.length > 2 ? sd(e.hr) : null;
    e.motion = e.mot.length ? mean(e.mot) : 0;
  }
  const obsEp = ep.filter((e) => e.obs);
  if (!obsEp.length) return null;
  const motions = obsEp.map((e) => e.motion);
  const mMed = median(motions), mMad = mad(motions) || 0.001;
  const stillCut = mMed + 1.5 * mMad, bigCut = mMed + 5 * mMad;
  for (const e of ep) { e.still = e.motion <= stillCut; e.big = e.motion >= bigCut; }

  const stillObs = ep.filter((e) => e.obs && e.still);
  const zArr = (k) => stillObs.map((e) => e[k]).filter((v) => v != null);
  const rkA = zArr('rk'), sdA = zArr('sdnn'), hsA = zArr('hrSd');

  for (let i = 0; i < n; i++) {
    const e = ep[i];
    if (!e.obs) { e.stage = 'none'; continue; }
    const loc = [];
    for (let j = Math.max(0, i - 180); j < Math.min(n, i + 181); j++) if (ep[j].obs && ep[j].still) loc.push(ep[j].hrMean);
    const hrMed = median(loc) ?? e.hrMean;
    const arousal = hrMed + Math.max(6, sd(loc));
    const p25 = quantile(loc, 0.25) ?? hrMed;
    const prevBig = i > 0 && ep[i - 1].big;
    if (e.hrMean >= arousal || (e.big && (e.hrMean >= hrMed || prevBig))) { e.stage = 'wake'; continue; }
    const z = {
      rk: e.rk != null && rkA.length > 10 ? robustZ(e.rk, rkA) : null,
      sdnn: e.sdnn != null && sdA.length > 10 ? robustZ(e.sdnn, sdA) : null,
      hrSd: e.hrSd != null && hsA.length > 10 ? robustZ(e.hrSd, hsA) : null,
    };
    const score = (w) => {
      let acc = 0, wsum = 0;
      for (const [k, wk] of Object.entries(w)) if (z[k] != null) { acc += wk * z[k]; wsum += Math.abs(wk); }
      return wsum ? acc / wsum : null;
    };
    const rem = score({ rk: 0.43, sdnn: 0.32, hrSd: 0.27 });
    const deep = score({ rk: -0.53, hrSd: -0.43, sdnn: -0.41 });
    if (rem != null && rem > 0.5 && !e.big && e.hrMean >= p25) e.stage = 'rem';
    else if (deep != null && deep > 0.3) e.stage = 'deep';
    else e.stage = 'light';
  }

  // 3-epoch mode filter.
  const st = ep.map((e) => e.stage);
  for (let i = 1; i < n - 1; i++) {
    if (st[i] === 'none') continue;
    if (st[i - 1] === st[i + 1] && st[i - 1] !== st[i] && st[i - 1] !== 'none') ep[i].stage = st[i - 1];
  }
  // Webster-style rescoring of short wake runs inside sleep.
  const rules = [[30, 8], [20, 6], [8, 2]]; // [sleep context epochs, max wake epochs]
  for (let i = 0; i < n; i++) {
    if (ep[i].stage !== 'wake') continue;
    let j = i; while (j < n && ep[j].stage === 'wake') j++;
    const len = j - i;
    let ctx = 0; for (let k = i - 1; k >= 0 && ep[k].stage !== 'wake' && ep[k].stage !== 'none'; k--) ctx++;
    if (rules.some(([c, w]) => ctx >= c && len <= w)) for (let k = i; k < j; k++) ep[k].stage = 'light';
    i = j - 1;
  }
  // Consolidation: REM bouts < 5 min and deep bouts < 3 min become light.
  const consolidate = (stage, minEp) => {
    for (let i = 0; i < n; i++) {
      if (ep[i].stage !== stage) continue;
      let j = i; while (j < n && ep[j].stage === stage) j++;
      if (j - i < minEp) for (let k = i; k < j; k++) ep[k].stage = 'light';
      i = j - 1;
    }
  };
  consolidate('rem', 10);
  consolidate('deep', 6);
  return ep;
}

function sleepAccounting(ep, win) {
  const obs = ep.filter((e) => e.stage !== 'none');
  if (obs.length * 30 < 0.5 * (win.end - win.start)) return null;
  const firstSleep = ep.findIndex((e) => ['light', 'deep', 'rem'].includes(e.stage));
  let lastSleep = -1; for (let i = ep.length - 1; i >= 0; i--) if (['light', 'deep', 'rem'].includes(ep[i].stage)) { lastSleep = i; break; }
  if (firstSleep < 0) return null;
  const cnt = (st) => ep.filter((e) => e.stage === st).length * 0.5; // minutes
  const lightMin = cnt('light'), deepMin = cnt('deep'), remMin = cnt('rem'), awakeMin = cnt('wake');
  const asleepMin = lightMin + deepMin + remMin;
  let disturbances = 0;
  for (let i = firstSleep; i <= lastSleep; i++) {
    if (ep[i].stage !== 'wake') continue;
    let j = i; while (j <= lastSleep && ep[j].stage === 'wake') j++;
    if (j - i >= 10) disturbances++;
    i = j - 1;
  }
  // Segments for the hypnogram.
  const segments = [];
  for (const e of ep) {
    const stg = e.stage === 'none' ? 'wake' : e.stage;
    const last = segments[segments.length - 1];
    if (last && last.stage === stg) last.end = e.t + 30;
    else segments.push({ start: e.t, end: e.t + 30, stage: stg });
  }
  return {
    start: win.start, end: win.end, method: win.method,
    inBedMin: (win.end - win.start) / 60, asleepMin, lightMin, deepMin, remMin, awakeMin,
    efficiency: (100 * asleepMin) / (obs.length * 0.5),
    disturbances, segments,
    latencyMin: (ep[firstSleep].t - win.start) / 60,
  };
}

// ── HRV (RMSSD in 5-min windows during sleep) ─────────────────────────────
function nightlyRmssd(beats, win) {
  const vals = [];
  for (let w0 = win.start; w0 + 300 <= win.end; w0 += 300) {
    const bw = beats.filter((b) => b.t >= w0 && b.t < w0 + 300);
    if (sum(bw.map((b) => b.rr)) > 1.1 * 300 * 1000) continue;
    const ok = bw.map((b, i) => {
      if (b.rr < 300 || b.rr > 2000) return false;
      const nb = bw.slice(Math.max(0, i - 2), i + 3).filter((_, k) => k !== Math.min(i, 2)).map((x) => x.rr);
      const m = median(nb);
      return m ? Math.abs(b.rr - m) / m <= 0.2 : false;
    });
    const diffs = [];
    for (let i = 1; i < bw.length; i++) {
      if (!ok[i] || !ok[i - 1]) continue;
      if (bw[i].t - bw[i - 1].t > bw[i].rr / 1000 + 1) continue;
      diffs.push(bw[i].rr - bw[i - 1].rr);
    }
    if (diffs.length < 20) continue;
    vals.push(Math.sqrt(mean(diffs.map((x) => x * x))));
  }
  return vals.length >= 3 ? mean(vals) : null;
}

// ── Resting HR: lowest 30-min mean during sleep ───────────────────────────
function restingHr(s, win) {
  const seg = s.filter((x) => x.ts >= win.start && x.ts < win.end && x.hr > 0);
  let best = null, lo = 0, acc = 0;
  for (let i = 0; i < seg.length; i++) {
    acc += seg[i].hr;
    while (seg[lo].ts < seg[i].ts - 1800) { acc -= seg[lo].hr; lo++; }
    const cnt = i - lo + 1;
    if (seg[i].ts - seg[lo].ts >= 1790 && cnt >= 0.9 * 1800) { const m = acc / cnt; if (best == null || m < best) best = m; }
  }
  return best;
}

// ── Respiratory rate via RSA (Lomb-Scargle on NN) ─────────────────────────
function lombPeak(t, y, fLo, fHi) {
  const n = t.length, my = mean(y);
  const yc = y.map((v) => v - my);
  let bestF = null, bestP = -1;
  for (let f = fLo; f <= fHi; f += 0.004) {
    const w = 2 * Math.PI * f;
    let s2 = 0, c2 = 0;
    for (let i = 0; i < n; i++) { s2 += Math.sin(2 * w * t[i]); c2 += Math.cos(2 * w * t[i]); }
    const tau = Math.atan2(s2, c2) / (2 * w);
    let yc_c = 0, yc_s = 0, cc = 0, ss = 0;
    for (let i = 0; i < n; i++) {
      const a = w * (t[i] - tau), co = Math.cos(a), si = Math.sin(a);
      yc_c += yc[i] * co; yc_s += yc[i] * si; cc += co * co; ss += si * si;
    }
    const p = (cc ? yc_c ** 2 / cc : 0) + (ss ? yc_s ** 2 / ss : 0);
    if (p > bestP) { bestP = p; bestF = f; }
  }
  return bestF;
}

function respiratoryRate(beats, win) {
  const clean = beats.filter((b) => b.rr >= 300 && b.rr <= 2000);
  if (clean.length < 30) return null;
  const nyq = 1 / (2 * (median(clean.map((b) => b.rr)) / 1000));
  const peaks = [];
  let windows = 0, artifacts = 0;
  for (let w0 = win.start; w0 + 300 <= win.end; w0 += 150) {
    const bw = clean.filter((b) => b.t >= w0 && b.t < w0 + 300);
    windows++;
    if (sum(bw.map((b) => b.rr)) < 0.8 * 300 * 1000) { artifacts++; continue; }
    const f = lombPeak(bw.map((b) => b.t - w0), bw.map((b) => b.rr), 0.15, Math.min(0.5, nyq));
    if (f) peaks.push(f * 60);
  }
  if (peaks.length < 3) return null;
  const m = median(peaks);
  const agree = peaks.filter((p) => Math.abs(p - m) <= 2).length / peaks.length;
  // Publish only when most windows agree and enough of the night had clean beats.
  if (agree < 0.5 || artifacts / windows > 0.7) return null;
  return m;
}

// ── Strain (Banister TRIMP, 0–21) and calories ────────────────────────────
function trimpWeight(x, sex) { return sex === 'f' ? 0.86 * Math.exp(1.67 * x) : 0.64 * Math.exp(1.92 * x); }

function strainAndCalories(awakeMins, p, rhr, hrMax, Q) {
  const age = ageOf(p);
  let exercise = 0, living = 0;
  const xs = [];
  for (const m of awakeMins) {
    const x = clamp((m.hr - rhr) / (hrMax - rhr), 0, 1);
    xs.push(x);
    const e = x * trimpWeight(x, p.sex) - Q * trimpWeight(Q, p.sex);
    if (x >= 0.4) exercise += e; else living += e;
  }
  const net = exercise + Math.max(0, living);
  const u = Math.min(1, Math.max(0, net) / 400);
  const strain = (21 * Math.log(1 + 14 * u)) / Math.log(15);

  let kcal = null;
  if (age && p.weightKg && p.heightCm) {
    const basalDay = 10 * p.weightKg + 6.25 * p.heightCm - 5 * age + (p.sex === 'f' ? -161 : 5);
    const basalMin = basalDay / 1440;
    const k = p.sex === 'f' ? [0.4472, -0.1263, 0.074, -20.4022] : [0.6309, 0.1988, 0.2017, -55.0969];
    const gate = rhr + 0.4 * (hrMax - rhr);
    let active = 0;
    for (const m of awakeMins) {
      if (m.hr < gate) continue;
      const keytel = Math.max(0, k[0] * Math.min(m.hr, hrMax) + k[1] * p.weightKg + k[2] * age + k[3]) / 4.184;
      active += Math.max(0, keytel - basalMin);
    }
    kcal = basalDay + active;
  }
  const quietHrr = awakeMins.length >= 360 ? median(xs) : null;
  // WHO intensity bands on heart-rate reserve: moderate 40–59 %, vigorous ≥ 60 %.
  const moderateMin = xs.filter((x) => x >= 0.4 && x < 0.6).length;
  const vigorousMin = xs.filter((x) => x >= 0.6).length;
  return { strain, kcal, quietHrr: quietHrr != null && quietHrr <= 0.4 ? quietHrr : null, moderateMin, vigorousMin };
}

// ── Recovery (robust z vs 28-day baseline, logistic map) ─────────────────
function recoveryScore(today, baseline, priorZ) {
  const inputs = [
    { k: 'lnRmssd', w: 0.4, sign: 1 },
    { k: 'rhr', w: 0.3, sign: -1 },
    { k: 'resp', w: 0.2, sign: -1 },
  ];
  const z = {};
  for (const inp of inputs) {
    const arr = baseline.map((d) => d[inp.k]).filter((v) => v != null && Number.isFinite(v));
    if (today[inp.k] == null || arr.length < 14) continue;
    if (inp.k === 'rhr' && sd(arr) < 1 && (mad(arr) || 0) < 1) continue;
    const zz = robustZ(today[inp.k], arr);
    if (zz != null) z[inp.k] = clamp(zz * inp.sign, -6, 6);
  }
  const parts = [];
  const auto = ['lnRmssd', 'rhr'].filter((k) => z[k] != null);
  if (auto.length) parts.push({ z: mean(auto.map((k) => z[k])), w: 0.7 });
  if (z.resp != null) parts.push({ z: z.resp, w: 0.2 });
  const wsum = sum(parts.map((p) => p.w));
  if (!parts.length || (auto.length + (z.resp != null ? 1 : 0)) < 2 || wsum < 0.5) return null;
  const comp = sum(parts.map((p) => p.z * p.w)) / wsum;
  if (Math.abs(comp) > 5) return { score: null, z: comp };
  let score;
  if (priorZ.length < 14) score = 100 / (1 + Math.exp(-comp));
  else {
    const sigma = Math.max(0.3, 1.4826 * (mad(priorZ) || 0));
    const c = clamp(median(priorZ), -0.5, 0.5);
    score = 100 / (1 + Math.exp((-0.65 * (comp - c)) / sigma));
  }
  return { score, z: comp, parts: z };
}

// ── MAIN ──────────────────────────────────────────────────────────────────
// samples: noon of day-1 → midnight ending `key`. prior: computed days before key.
// imported: rows from the WHOOP export (used as baseline when own history is short).
export function computeDay(key, samples, profile, prior = [], imported = []) {
  const s = samples.filter((x) => x.ts > 0).sort((a, b) => a.ts - b.ts);
  const notes = [];
  const dayStart = localMidnight(key), dayEnd = dayStart + 86400;
  const recent = prior.slice(-28);

  // Habitual midsleep from previous nights.
  const mids = recent.filter((d) => d.sleep?.start).map((d) => hourOf((d.sleep.start + d.sleep.end) / 2));
  const habitualMid = mids.length >= 3 ? median(mids.map((h) => (h < 12 ? h + 24 : h))) % 24 : null;

  // Sleep ending on `key`: search noon of day-1 → midnight ending key... but sleep must end today.
  const searchSlice = s.filter((x) => x.ts < dayStart + 18 * 3600);
  let win = detectSleep(searchSlice, habitualMid);
  if (win && (win.end < dayStart || win.end > dayEnd)) win = null;

  let sleep = null, hrv = null, lnRmssd = null, rhr = null, resp = null;
  if (win) {
    const ep = stageSleep(s, win);
    sleep = ep ? sleepAccounting(ep, win) : null;
    if (sleep) {
      if (sleep.method === 'battito') notes.push('Sonno riconosciuto dal battito (poco movimento registrato): stima meno precisa.');
      const beats = beatsIn(s, win.start, win.end);
      hrv = nightlyRmssd(beats, win);
      lnRmssd = hrv ? Math.log(hrv) : null;
      if (sleep.asleepMin >= 180) rhr = restingHr(s, win);
      resp = respiratoryRate(beats, win);
    }
  } else notes.push('Nessun sonno principale riconosciuto per la notte scorsa.');

  // Sleep need and performance.
  if (sleep) {
    const nights = recent.filter((d) => d.sleep?.asleepMin);
    const free = nights.filter((d) => { const wd = new Date(d.day + 'T12:00:00').getDay(); return wd === 0 || wd === 6; }).map((d) => d.sleep.asleepMin);
    const last7 = nights.slice(-7).map((d) => d.sleep.asleepMin);
    let baseNeed = (profile.sleepGoalH || 8) * 60, debt = 0;
    if (free.length >= 3 && last7.length >= 3) {
      const osd = quantile(free, 0.75);
      baseNeed = osd;
      debt = osd - median(last7);
    }
    const prevStrain = prior.length ? prior[prior.length - 1].strain || 0 : 0;
    sleep.needMin = clamp(clamp(baseNeed, 420, 570) + Math.max(debt, 0) + (prevStrain / 21) * 45, 360, 660);
    sleep.debtMin = Math.max(0, debt);
    sleep.performance = clamp((100 * sleep.asleepMin) / sleep.needMin, 0, 100);
    // Consistency: onset/wake regularity vs the previous 4 nights.
    const last4 = recent.filter((d) => d.sleep?.start).slice(-4);
    if (last4.length >= 2) {
      const tod = (t) => { const h = hourOf(t); return h < 12 ? h + 24 : h; };
      const dOn = mean(last4.map((d) => Math.abs(tod(d.sleep.start) - tod(sleep.start)))) * 60;
      const dOff = mean(last4.map((d) => Math.abs(hourOf(d.sleep.end) - hourOf(sleep.end)))) * 60;
      sleep.consistency = clamp(100 * (1 - (dOn + dOff) / 2 / 120), 0, 100);
    }
  }

  // Baseline for recovery: own nights first, WHOOP history to fill the gap.
  let baseline = recent.map((d) => ({ lnRmssd: d.lnRmssd, rhr: d.rhr, resp: d.resp }));
  const ownCount = baseline.filter((d) => d.lnRmssd != null).length;
  let usedImported = false;
  if (ownCount < 14 && imported.length) {
    const need = 28 - baseline.length;
    const fill = imported.slice(-Math.max(0, need)).map((r) => ({ lnRmssd: r.hrv ? Math.log(r.hrv) : null, rhr: r.rhr ?? null, resp: r.respRate ?? null }));
    if (fill.length) { baseline = [...fill, ...baseline]; usedImported = true; }
  }
  const priorZ = recent.map((d) => d.recoveryZ).filter((v) => v != null);
  const rec = recoveryScore({ lnRmssd, rhr, resp }, baseline, priorZ);
  const recovery = rec?.score ?? null;
  if (recovery == null) {
    const have = baseline.filter((d) => d.lnRmssd != null).length;
    notes.push(have < 14 ? `Recupero in calibrazione: servono 14 notti di riferimento (ora ${have}).`
      : rec?.z != null ? 'Valori della notte molto diversi dal solito: punteggio non mostrato. Guarda HRV e battito a riposo.'
      : 'Recupero non calcolabile per questa notte (dati insufficienti).');
  } else if (usedImported) notes.push('Recupero calcolato usando anche lo storico WHOOP importato come riferimento.');

  // Strain and calories over today's awake minutes.
  const hrMax = hrMaxOf(profile);
  const rhrRef = rhr ?? median(recent.map((d) => d.rhr).filter(Boolean)) ?? median(imported.slice(-14).map((r) => r.rhr).filter(Boolean)) ?? null;
  const mins = perMinute(s, dayStart, dayEnd).filter((m) => !(sleep && m.t >= sleep.start && m.t < sleep.end));
  let strain = null, kcal = null, quietHrr = null, moderateMin = null, vigorousMin = null;
  if (!hrMax || !profile.sex) notes.push('Completa il profilo (anno di nascita e sesso) per calcolare lo sforzo.');
  else if (!rhrRef) notes.push('Sforzo non ancora calcolabile: manca un battito a riposo di riferimento.');
  else if (mins.length >= 30) {
    const Qs = recent.map((d) => d.quietHrr).filter((v) => v != null);
    const Q = Qs.length >= 3 ? median(Qs) : 0.2;
    if (Qs.length < 7) notes.push('Sforzo in calibrazione nei primi 7 giorni.');
    const r = strainAndCalories(mins, profile, rhrRef, hrMax, Q);
    strain = r.strain; kcal = r.kcal; quietHrr = r.quietHrr;
    moderateMin = r.moderateMin; vigorousMin = r.vigorousMin;
    if (kcal == null) notes.push('Aggiungi peso e altezza nel profilo per le calorie.');
  }

  const dayHr = perMinute(s, dayStart - 6 * 3600, dayEnd);
  const hrSeries = [];
  for (let i = 0; i < dayHr.length; i += 5) {
    const chunk = dayHr.slice(i, i + 5);
    hrSeries.push({ t: chunk[0].t, v: Math.round(mean(chunk.map((c) => c.hr))) });
  }
  const awakeHrs = mins.map((m) => m.hr);

  return {
    day: key, computedAt: Date.now(),
    sleep, hrv, lnRmssd, rhr, resp,
    recovery, recoveryZ: rec?.z ?? null,
    strain, kcal, quietHrr, moderateMin, vigorousMin,
    // VO2max estimate (Uth et al. 2004): 15.3 × HRmax / HRrest.
    vo2max: rhr && hrMax ? (15.3 * hrMax) / rhr : null,
    avgHr: mean(awakeHrs.concat(sleep ? s.filter((x) => x.ts >= sleep.start && x.ts < sleep.end && x.hr).map((x) => x.hr) : [])),
    maxHr: awakeHrs.length ? Math.max(...awakeHrs) : null,
    strainTarget: recovery == null ? null : recovery < 26 ? [0, 5] : recovery < 37 ? [5, 10] : recovery < 61 ? [9, 14] : [13, 18],
    hrSeries, notes,
    samples: s.filter((x) => x.ts >= dayStart && x.ts < dayEnd).length,
  };
}
