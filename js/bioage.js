// Polso — biological age, a transparent estimate.
//
// Base: "fitness age" = the age at which the median person of your sex has
// your estimated VO2max (FRIEND registry treadmill 50th percentiles,
// Kaminsky et al., Mayo Clin Proc 2015, Table 3). VO2max is estimated from
// heart rate (Uth et al. 2004: 15.3 × HRmax / HRrest).
// Adjustments (heuristic, bounded, shown to the user): HRV vs an age reference,
// sleep duration, sleep regularity, weekly moderate/vigorous activity (WHO 2020).
// Not a medical or validated measure.

const FRIEND_P50 = {
  m: [[25, 48.0], [35, 42.4], [45, 37.8], [55, 32.6], [65, 28.2], [75, 24.4]],
  f: [[25, 37.6], [35, 30.2], [45, 26.7], [55, 23.4], [65, 20.0], [75, 18.3]],
};

const median = (a) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const mean = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : null);
const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));

export function vo2Norm(age, sex) {
  const t = FRIEND_P50[sex === 'f' ? 'f' : 'm'];
  if (age <= t[0][0]) { const [a0, v0] = t[0], [a1, v1] = t[1]; return v0 + ((v1 - v0) / (a1 - a0)) * (age - a0); }
  for (let i = 1; i < t.length; i++) {
    const [a0, v0] = t[i - 1], [a1, v1] = t[i];
    if (age <= a1) return v0 + ((v1 - v0) * (age - a0)) / (a1 - a0);
  }
  const [a0, v0] = t[t.length - 2], [a1, v1] = t[t.length - 1];
  return v1 + ((v1 - v0) / (a1 - a0)) * (age - a1);
}

// Age at which the median VO2max equals `vo2` (the curve falls with age).
export function fitnessAge(vo2, sex) {
  let lo = 10, hi = 100;
  for (let i = 0; i < 50; i++) { const mid = (lo + hi) / 2; if (vo2Norm(mid, sex) > vo2) lo = mid; else hi = mid; }
  return clamp((lo + hi) / 2, 18, 95);
}

const hrvNorm = (age) => Math.exp(4.6 - 0.02 * age); // ms, approximate nightly RMSSD reference

export function biologicalAge(days, profile, { window = 30 } = {}) {
  const age = profile.birthYear ? new Date().getFullYear() - profile.birthYear : null;
  if (!age) return { status: 'profile', message: 'Inserisci l\'anno di nascita nel Profilo.' };
  const sex = profile.sex === 'f' ? 'f' : 'm';
  const recent = days.filter((d) => d.sleep || d.rhr || d.strain != null).slice(-window);
  const vo2s = recent.map((d) => d.vo2max).filter((v) => v > 0);
  if (vo2s.length < 7) return { status: 'calibrating', have: vo2s.length, need: 7, age };

  const factors = [];
  const vo2 = median(vo2s);
  const fAge = fitnessAge(vo2, sex);
  // The heart-rate VO2max estimate is rough (±10–15 %): cap its weight.
  const vo2Years = clamp(fAge - age, -10, 10);
  factors.push({
    key: 'vo2', label: 'Forma cardiovascolare (VO2max stimato)',
    value: `${vo2.toFixed(1)} ml/kg/min`, ref: `media per la tua età: ${vo2Norm(age, sex).toFixed(1)}`,
    years: vo2Years, note: `Stimato da battito massimo e a riposo (età di forma fisica ${Math.round(fAge)} anni, peso massimo ±10 anni).`,
  });
  let bio = age + vo2Years;

  const hrvs = recent.map((d) => d.hrv).filter((v) => v > 0);
  if (hrvs.length >= 7) {
    const h = median(hrvs);
    const adj = clamp((-(Math.log(h) - Math.log(hrvNorm(age))) / 0.02) * 0.25, -2, 2);
    factors.push({ key: 'hrv', label: 'Variabilità cardiaca (HRV)', value: `${Math.round(h)} ms`, ref: `riferimento per età: ~${Math.round(hrvNorm(age))} ms`, years: adj });
    bio += adj;
  }

  const sleeps = recent.map((d) => d.sleep?.asleepMin).filter((v) => v > 0);
  if (sleeps.length >= 7) {
    const hrs = mean(sleeps) / 60;
    const adj = hrs >= 7 && hrs <= 9 ? -0.5 : hrs < 6 ? 1.5 : hrs < 7 ? 0.5 : hrs > 9.5 ? 0.5 : 0;
    factors.push({ key: 'sleep', label: 'Ore di sonno', value: `${hrs.toFixed(1)} h a notte`, ref: 'consigliate: 7–9 h', years: adj });
    bio += adj;
  }

  const cons = recent.map((d) => d.sleep?.consistency).filter((v) => v != null);
  if (cons.length >= 7) {
    const c = median(cons);
    const adj = c >= 80 ? -0.5 : c < 60 ? 1 : 0;
    factors.push({ key: 'consistency', label: 'Regolarità del sonno', value: `${Math.round(c)}%`, ref: 'buona: 80% o più', years: adj });
    bio += adj;
  }

  const act = recent.filter((d) => d.moderateMin != null);
  if (act.length >= 7) {
    const weekly = (act.reduce((s, d) => s + d.moderateMin + 2 * (d.vigorousMin || 0), 0) / act.length) * 7;
    const adj = weekly >= 300 ? -1.5 : weekly >= 150 ? -1 : weekly >= 75 ? 0 : 1.5;
    factors.push({ key: 'activity', label: 'Attività fisica', value: `${Math.round(weekly)} min/settimana`, ref: 'OMS: 150–300 min (intensi valgono doppio)', years: adj });
    bio += adj;
  }

  bio = clamp(bio, age - 15, age + 15);
  return { status: 'ok', age, bioAge: Math.round(bio * 10) / 10, delta: Math.round((bio - age) * 10) / 10, factors, days: recent.length };
}

// Biological age over time: one value per day using the trailing window.
export function bioAgeSeries(days, profile, n = 90) {
  const out = [];
  const slice = days.slice(-n);
  for (let i = 0; i < slice.length; i++) {
    const idx = days.indexOf(slice[i]);
    const r = biologicalAge(days.slice(0, idx + 1), profile);
    out.push({ day: slice[i].day, v: r.status === 'ok' ? r.bioAge : null });
  }
  return out;
}
