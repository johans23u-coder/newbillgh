// Minimal animated charts as plain HTML/SVG (no libraries). Animations are CSS-only
// and switch off for people who prefer reduced motion.
import { esc, tk } from './views.js';

export const PALETTE = ['#2f7d4f', '#5b8def', '#e0a32e', '#d9644a', '#8e6bd6', '#3fa7a0', '#c2558f', '#7a8a3a', '#9aa5a0'];

/** Count-up number (animated by app.js). */
export const num = (value, { money = false, suffix = '' } = {}) =>
  `<span class="count" data-count="${Number(value) || 0}" data-money="${money ? 1 : 0}" data-suffix="${esc(suffix)}">${money ? tk(value) : `${Number(value || 0).toLocaleString('en-IN')}${esc(suffix)}`}</span>`;

export function kpis(items) {
  return `<div class="tiles kpis">${items.map((k, i) => `<${k.href ? `a href="${esc(k.href)}"` : 'div'} class="tile kpi ${k.cls || ''}" style="--i:${i}">
    <span>${esc(k.label)}</span><strong>${k.html ?? num(k.value, k)}</strong>${k.sub ? `<small>${k.sub}</small>` : ''}
    ${k.trend !== undefined && k.trend !== null ? `<em class="trend ${k.trend >= 0 ? 'up' : 'down'}">${k.trend >= 0 ? '▲' : '▼'} ${Math.abs(k.trend)}%</em>` : ''}</${k.href ? 'a' : 'div'}>`).join('')}</div>`;
}

/** Vertical bars. series: [{ label, value, sub? }] */
export function bars(series, { money = true, height = 180, showLabels = true, color } = {}) {
  if (!series.length) return '<p class="muted">No data for this period.</p>';
  const max = Math.max(1, ...series.map((x) => Number(x.value) || 0));
  const total = series.reduce((t, x) => t + (Number(x.value) || 0), 0);
  return `<div class="vbars" style="height:${height}px">${series.map((x, i) => `<div class="vbar" title="${esc(x.label)}: ${money ? tk(x.value) : x.value}${x.sub ? ` · ${esc(x.sub)}` : ''}">
      <i style="--h:${((Number(x.value) || 0) / max * 100).toFixed(1)}%;--i:${i};${color ? `background:${color}` : ''}"></i>${showLabels ? `<span>${esc(x.label)}</span>` : ''}</div>`).join('')}</div>
    <p class="muted chart-max">Highest ${money ? tk(max) : max.toLocaleString('en-IN')} · total ${money ? tk(total) : total.toLocaleString('en-IN')}</p>`;
}

/** Horizontal breakdown rows. rows: [{ label, value, sub? }] */
export function hbars(rows, { money = false, max: maxIn, color } = {}) {
  if (!rows.length) return '<p class="muted">No data for this period.</p>';
  const max = maxIn || Math.max(1, ...rows.map((r) => Number(r.value) || 0));
  return `<div class="hbars">${rows.map((r, i) => `<div class="hbar" style="--i:${i}">
    <div class="hl"><span>${esc(r.label)}</span><b>${money ? tk(r.value) : Number(r.value || 0).toLocaleString('en-IN')}</b></div>
    <div class="ht"><i style="--w:${((Number(r.value) || 0) / max * 100).toFixed(1)}%;${color || r.color ? `background:${r.color || color}` : ''}"></i></div>
    ${r.sub ? `<small class="muted">${r.sub}</small>` : ''}</div>`).join('')}</div>`;
}

/** Donut. segments: [{ label, value, color? }] */
export function donut(segments, { center = '', sub = '', money = false } = {}) {
  const segs = segments.filter((s) => Number(s.value) > 0);
  const total = segs.reduce((t, s) => t + Number(s.value), 0);
  if (!total) return '<p class="muted">No data for this period.</p>';
  const R = 42; const C = 2 * Math.PI * R;
  let off = 0;
  const arcs = segs.map((s, i) => {
    const len = (Number(s.value) / total) * C;
    const el = `<circle r="${R}" cx="50" cy="50" fill="none" stroke="${s.color || PALETTE[i % PALETTE.length]}" stroke-width="14"
      stroke-dasharray="${len.toFixed(2)} ${(C - len).toFixed(2)}" stroke-dashoffset="${(-off).toFixed(2)}" style="--i:${i};--len:${len.toFixed(2)}"><title>${esc(s.label)}: ${money ? tk(s.value) : s.value}</title></circle>`;
    off += len;
    return el;
  }).join('');
  return `<div class="donut-wrap"><svg class="donut" viewBox="0 0 100 100" role="img" aria-label="Breakdown chart"><g transform="rotate(-90 50 50)">${arcs}</g>
    <text x="50" y="${sub ? 49 : 54}" text-anchor="middle" class="dc">${esc(center)}</text>${sub ? `<text x="50" y="61" text-anchor="middle" class="ds">${esc(sub)}</text>` : ''}</svg>
    <ul class="legend">${segs.map((s, i) => `<li><i style="background:${s.color || PALETTE[i % PALETTE.length]}"></i>${esc(s.label)} <b>${money ? tk(s.value) : Number(s.value).toLocaleString('en-IN')}</b> <small class="muted">${Math.round(Number(s.value) / total * 100)}%</small></li>`).join('')}</ul></div>`;
}

/** Line chart for 1–3 series over the same labels. series: [{ name, values, color? }] */
export function line(labels, series, { money = true, height = 200 } = {}) {
  if (!labels.length) return '<p class="muted">No data.</p>';
  const all = series.flatMap((s) => s.values.map(Number));
  const max = Math.max(1, ...all); const min = Math.min(0, ...all);
  const W = 1000; const H = height + 18; const pad = 24; const bottom = 18; // room for month labels
  const x = (i) => pad + (labels.length === 1 ? (W - 2 * pad) / 2 : (i * (W - 2 * pad)) / (labels.length - 1));
  const y = (v) => H - bottom - pad / 2 - ((v - min) / (max - min || 1)) * (H - bottom - pad);
  const paths = series.map((s, si) => {
    const d = s.values.map((v, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(Number(v)).toFixed(1)}`).join(' ');
    const c = s.color || PALETTE[si % PALETTE.length];
    return `<path d="${d}" fill="none" stroke="${c}" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round" class="ln" pathLength="1" style="--i:${si}"/>
      ${s.values.map((v, i) => `<circle cx="${x(i).toFixed(1)}" cy="${y(Number(v)).toFixed(1)}" r="3" fill="${c}" class="pt"><title>${esc(labels[i])} · ${esc(s.name)}: ${money ? tk(v) : v}</title></circle>`).join('')}`;
  }).join('');
  const zero = min < 0 ? `<line x1="${pad}" x2="${W - pad}" y1="${y(0)}" y2="${y(0)}" class="zero"/>` : '';
  return `<svg class="linechart" viewBox="0 0 ${W} ${H}" role="img" aria-label="Trend chart">
    <line x1="${pad}" x2="${W - pad}" y1="${y(min)}" y2="${y(min)}" class="axis-line"/>${zero}${paths}
    ${labels.map((l, i) => (labels.length > 16 && i % Math.ceil(labels.length / 12) ? '' : `<text x="${x(i).toFixed(1)}" y="${H - 4}" text-anchor="middle" class="xl">${esc(l)}</text>`)).join('')}</svg>
    <ul class="legend inline">${series.map((s, si) => `<li><i style="background:${s.color || PALETTE[si % PALETTE.length]}"></i>${esc(s.name)}</li>`).join('')}</ul>`;
}

/** Tiny sparkline. */
export function spark(values, { color = '#2f7d4f' } = {}) {
  if (!values.length) return '';
  const max = Math.max(1, ...values); const W = 100; const H = 28;
  const d = values.map((v, i) => `${i ? 'L' : 'M'}${(values.length === 1 ? 50 : (i * W) / (values.length - 1)).toFixed(1)},${(H - 2 - (v / max) * (H - 4)).toFixed(1)}`).join(' ');
  return `<svg class="spark" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none"><path d="${d}" fill="none" stroke="${color}" stroke-width="2" pathLength="1" class="ln"/></svg>`;
}

/** Bangladesh divisions as a minimal tile map, shaded by value. data: { [division]: { value, sub } } */
const DIV_TILES = [
  ['Rangpur', 1, 0], ['Rajshahi', 0, 1], ['Mymensingh', 2, 1], ['Sylhet', 3, 1],
  ['Khulna', 0, 2], ['Dhaka', 1, 2], ['Chattogram', 3, 2], ['Barishal', 1, 3],
];
export function divisionMap(data, { money = false } = {}) {
  const max = Math.max(1, ...Object.values(data).map((d) => d.value || 0));
  return `<div class="tilemap">${DIV_TILES.map(([name, cx, cy], i) => {
    const d = data[name] || { value: 0 };
    const a = d.value ? 0.12 + 0.88 * (d.value / max) : 0.04;
    return `<div class="tile-div ${a > 0.55 ? 'dark' : ''}" style="grid-column:${cx + 1};grid-row:${cy + 1};--a:${a.toFixed(2)};--i:${i}" title="${esc(name)}: ${money ? tk(d.value) : d.value}">
      <span>${esc(name)}</span><b>${money ? tk(d.value) : Number(d.value || 0).toLocaleString('en-IN')}</b>${d.sub ? `<small>${d.sub}</small>` : ''}</div>`;
  }).join('')}</div>`;
}
