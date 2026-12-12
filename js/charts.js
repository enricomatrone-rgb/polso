// Polso — tiny dependency-free SVG charts.

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

export function recoveryColor(v) {
  if (v == null) return 'var(--muted)';
  // Bands of the logistic score: < 26 rest, 26–37 take it easy, ≥ 37 good.
  return v >= 37 ? 'var(--rec-high)' : v >= 26 ? 'var(--rec-mid)' : 'var(--rec-low)';
}

// Circular gauge. value in [0,max]; text shown in the centre.
export function ring(el, { value, max, color, text, sub }) {
  const r = 40, c = 2 * Math.PI * r;
  const frac = value == null ? 0 : Math.max(0, Math.min(1, value / max));
  el.innerHTML = `<svg viewBox="0 0 100 100" role="img" aria-label="${esc(text)}">
    <circle cx="50" cy="50" r="${r}" fill="none" stroke="var(--surface-2)" stroke-width="9"/>
    <circle cx="50" cy="50" r="${r}" fill="none" stroke="${color}" stroke-width="9" stroke-linecap="round"
      stroke-dasharray="${(c * frac).toFixed(1)} ${c.toFixed(1)}" transform="rotate(-90 50 50)"/>
    <text x="50" y="${sub ? 52 : 57}" text-anchor="middle" fill="var(--text)" font-size="22" font-weight="700">${esc(text)}</text>
    ${sub ? `<text x="50" y="68" text-anchor="middle" fill="var(--muted)" font-size="10">${esc(sub)}</text>` : ''}
  </svg>`;
}

// Line chart over time. points: [{t (unix s), v}] ; gaps where v == null.
export function line(el, points, { color = 'var(--accent)', height = 140, yMin, yMax, unit = '', timeFmt = 'hm', bars = false } = {}) {
  const pts = points.filter((p) => p.v != null && Number.isFinite(p.v));
  if (!pts.length) { el.innerHTML = '<p class="note">Nessun dato</p>'; return; }
  const W = Math.max(260, Math.round(el.clientWidth || 600)), H = height, L = 34, R = 8, T = 8, B = 20;
  const t0 = points[0].t, t1 = points[points.length - 1].t || t0 + 1;
  let lo = yMin ?? Math.min(...pts.map((p) => p.v));
  let hi = yMax ?? Math.max(...pts.map((p) => p.v));
  if (hi === lo) { hi += 1; lo -= 1; }
  const pad = (hi - lo) * 0.08;
  if (yMin == null) lo -= pad;
  if (yMax == null) hi += pad;
  const x = (t) => L + ((t - t0) / Math.max(1, t1 - t0)) * (W - L - R);
  const y = (v) => T + (1 - (v - lo) / (hi - lo)) * (H - T - B);
  let body = '';
  if (bars) {
    const bw = Math.max(3, ((W - L - R) / points.length) * 0.65);
    for (const p of pts) {
      const c = typeof color === 'function' ? color(p.v) : color;
      body += `<rect x="${(x(p.t) - bw / 2).toFixed(1)}" y="${y(p.v).toFixed(1)}" width="${bw.toFixed(1)}" height="${(H - B - y(p.v)).toFixed(1)}" rx="2" fill="${c}"/>`;
    }
  } else {
    let d = '', pen = false;
    for (const p of points) {
      if (p.v == null || !Number.isFinite(p.v)) { pen = false; continue; }
      d += `${pen ? 'L' : 'M'}${x(p.t).toFixed(1)},${y(p.v).toFixed(1)}`;
      pen = true;
    }
    body = `<path d="${d}" fill="none" stroke="${color}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>`;
    if (pts.length <= 31) body += pts.map((p) => `<circle cx="${x(p.t).toFixed(1)}" cy="${y(p.v).toFixed(1)}" r="2.5" fill="${color}"/>`).join('');
  }
  const ticks = 4;
  let grid = '';
  for (let i = 0; i <= ticks; i++) {
    const v = lo + ((hi - lo) * i) / ticks;
    grid += `<line class="axis" x1="${L}" x2="${W - R}" y1="${y(v).toFixed(1)}" y2="${y(v).toFixed(1)}" stroke-dasharray="2 4"/>
      <text x="${L - 4}" y="${(y(v) + 3).toFixed(1)}" text-anchor="end">${Math.round(v)}${unit}</text>`;
  }
  const fmt = (t) => {
    const d = new Date(t * 1000);
    return timeFmt === 'hm' ? `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}` : `${d.getDate()}/${d.getMonth() + 1}`;
  };
  let xl = '';
  for (let i = 0; i <= 4; i++) {
    const t = t0 + ((t1 - t0) * i) / 4;
    xl += `<text x="${x(t).toFixed(1)}" y="${H - 5}" text-anchor="${i === 0 ? 'start' : i === 4 ? 'end' : 'middle'}">${fmt(t)}</text>`;
  }
  el.innerHTML = `<svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}">${grid}${body}${xl}</svg>`;
}

const STAGE = {
  wake: { y: 0, c: 'var(--st-wake)' },
  rem: { y: 1, c: 'var(--st-rem)' },
  light: { y: 2, c: 'var(--st-light)' },
  deep: { y: 3, c: 'var(--st-deep)' },
};

// Hypnogram. segments: [{start, end, stage}]
export function hypnogram(el, segments) {
  if (!segments?.length) { el.innerHTML = '<p class="note">Nessun sonno rilevato per questa notte</p>'; return; }
  const W = Math.max(260, Math.round(el.clientWidth || 600)), H = 150, L = 8, R = 8, T = 8, B = 20, rowH = (H - T - B) / 4;
  const t0 = segments[0].start, t1 = segments[segments.length - 1].end;
  const x = (t) => L + ((t - t0) / Math.max(1, t1 - t0)) * (W - L - R);
  let body = '';
  for (const s of segments) {
    const st = STAGE[s.stage] || STAGE.light;
    body += `<rect x="${x(s.start).toFixed(1)}" y="${(T + st.y * rowH + 2).toFixed(1)}" width="${Math.max(1, x(s.end) - x(s.start)).toFixed(1)}" height="${(rowH - 4).toFixed(1)}" rx="2" fill="${st.c}"/>`;
  }
  const fmt = (t) => { const d = new Date(t * 1000); return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };
  let xl = '';
  for (let i = 0; i <= 4; i++) {
    const t = t0 + ((t1 - t0) * i) / 4;
    xl += `<text x="${x(t).toFixed(1)}" y="${H - 5}" text-anchor="${i === 0 ? 'start' : i === 4 ? 'end' : 'middle'}">${fmt(t)}</text>`;
  }
  el.innerHTML = `<svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}">${body}${xl}</svg>`;
}
