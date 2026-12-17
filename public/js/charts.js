// Small SVG chart helper: lines, dots and baseline bars on a date axis,
// with a crosshair + tooltip on hover or tap.
import { daysBetween, addDays } from "./model.js";

const W = 340;
const PAD = { l: 34, r: 8, t: 10, b: 20 };

function niceTicks(min, max, count = 4) {
  if (min === max) { min -= 1; max += 1; }
  const span = max - min;
  const step0 = span / count;
  const mag = 10 ** Math.floor(Math.log10(step0));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= step0) || step0;
  const lo = Math.floor(min / step) * step;
  const hi = Math.ceil(max / step) * step;
  const ticks = [];
  for (let v = lo; v <= hi + step / 2; v += step) ticks.push(Math.round(v * 1000) / 1000);
  return { lo, hi, ticks };
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
export function shortDate(d) {
  return `${MONTHS[Number(d.slice(5, 7)) - 1]} ${Number(d.slice(8, 10))}`;
}

// opts: { from, to, height, lines:[{points:[{day,v}], color, dash, width}],
//         dots:[{points, color}], bars:{points:[{day,v}], color:(v)=>css},
//         zero:boolean, yFmt:(v)=>string, tip:(day)=>html|null, include:[numbers] }
export function renderChart(container, opts) {
  const H = opts.height || 180;
  const from = opts.from;
  const to = opts.to;
  const n = Math.max(1, daysBetween(from, to));
  const iw = W - PAD.l - PAD.r;
  const ih = H - PAD.t - PAD.b;

  const values = [...(opts.include || [])];
  for (const l of opts.lines || []) for (const p of l.points) if (p.v != null) values.push(p.v);
  for (const s of opts.dots || []) for (const p of s.points) if (p.v != null) values.push(p.v);
  if (opts.bars) for (const p of opts.bars.points) if (p.v != null) values.push(p.v);
  if (opts.zero) values.push(0);
  if (!values.length) {
    container.innerHTML = `<p class="empty">Not enough data yet.</p>`;
    return;
  }
  const { lo, hi, ticks } = niceTicks(Math.min(...values), Math.max(...values));
  const x = (d) => PAD.l + (daysBetween(from, d) / n) * iw;
  const y = (v) => PAD.t + ih - ((v - lo) / (hi - lo || 1)) * ih;
  const fmt = opts.yFmt || ((v) => String(v));

  let svg = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${opts.label || "chart"}">`;
  svg += `<g class="grid">`;
  for (const t of ticks) svg += `<line x1="${PAD.l}" x2="${W - PAD.r}" y1="${y(t)}" y2="${y(t)}"/>`;
  svg += `</g><g class="axis">`;
  for (const t of ticks) svg += `<text x="${PAD.l - 5}" y="${y(t) + 3}" text-anchor="end">${fmt(t)}</text>`;
  const xticks = [from, addDays(from, Math.round(n / 2)), to];
  xticks.forEach((d, i) => {
    svg += `<text x="${x(d)}" y="${H - 4}" text-anchor="${i === 0 ? "start" : i === 2 ? "end" : "middle"}">${shortDate(d)}</text>`;
  });
  svg += `</g>`;

  if (opts.bars) {
    const bw = Math.max(2, Math.min(14, (iw / (n + 1)) * 0.7));
    const y0 = y(Math.max(lo, Math.min(hi, 0)));
    for (const p of opts.bars.points) {
      if (p.v == null) continue;
      const yy = y(p.v);
      const top = Math.min(yy, y0);
      const h = Math.max(1, Math.abs(yy - y0));
      const r = Math.min(4, bw / 2, h / 2);
      const cx = x(p.day) - bw / 2;
      // Rounded at the data end, square at the baseline.
      const path = p.v >= 0
        ? `M${cx},${y0} V${top + r} Q${cx},${top} ${cx + r},${top} H${cx + bw - r} Q${cx + bw},${top} ${cx + bw},${top + r} V${y0} Z`
        : `M${cx},${y0} V${top + h - r} Q${cx},${top + h} ${cx + r},${top + h} H${cx + bw - r} Q${cx + bw},${top + h} ${cx + bw},${top + h - r} V${y0} Z`;
      svg += `<path d="${path}" fill="${opts.bars.color(p.v)}"/>`;
    }
  }
  if (opts.zero && lo < 0 && hi > 0) svg += `<line class="zero" x1="${PAD.l}" x2="${W - PAD.r}" y1="${y(0)}" y2="${y(0)}"/>`;

  for (const l of opts.lines || []) {
    let d = "";
    let pen = false;
    for (const p of l.points) {
      if (p.v == null) { pen = false; continue; }
      d += `${pen ? "L" : "M"}${x(p.day).toFixed(1)},${y(p.v).toFixed(1)}`;
      pen = true;
    }
    if (d) svg += `<path d="${d}" fill="none" stroke="${l.color}" stroke-width="${l.width || 2}" stroke-linejoin="round" stroke-linecap="round" ${l.dash ? `stroke-dasharray="${l.dash}"` : ""}/>`;
  }
  for (const s of opts.dots || []) {
    for (const p of s.points) {
      if (p.v == null) continue;
      svg += `<circle cx="${x(p.day)}" cy="${y(p.v)}" r="${s.r || 3}" fill="${s.color}" fill-opacity="${s.opacity ?? 0.55}" stroke="var(--card)" stroke-width="1"/>`;
    }
  }
  svg += `<line class="cross" x1="0" x2="0" y1="${PAD.t}" y2="${PAD.t + ih}" stroke="var(--text-3)" stroke-width="1" stroke-dasharray="3 3" visibility="hidden"/>`;
  svg += `<rect class="hit" x="${PAD.l}" y="0" width="${iw}" height="${H}" fill="transparent"/></svg>`;

  container.classList.add("chart");
  container.innerHTML = svg + `<div class="tip" hidden></div>`;
  if (!opts.tip) return;

  const svgEl = container.querySelector("svg");
  const cross = svgEl.querySelector(".cross");
  const tip = container.querySelector(".tip");
  const show = (ev) => {
    const box = svgEl.getBoundingClientRect();
    const sx = ((ev.clientX - box.left) / box.width) * W;
    const idx = Math.round(((sx - PAD.l) / iw) * n);
    const d = addDays(from, Math.max(0, Math.min(n, idx)));
    const html = opts.tip(d);
    if (!html) return hide();
    const px = x(d);
    cross.setAttribute("x1", px);
    cross.setAttribute("x2", px);
    cross.setAttribute("visibility", "visible");
    tip.hidden = false;
    tip.innerHTML = `<b>${shortDate(d)}</b>${html}`;
    const left = (px / W) * box.width;
    tip.style.left = `${Math.max(60, Math.min(box.width - 60, left))}px`;
    tip.style.top = `${(PAD.t / H) * box.height + 4}px`;
  };
  const hide = () => {
    tip.hidden = true;
    cross.setAttribute("visibility", "hidden");
  };
  svgEl.addEventListener("pointermove", show);
  svgEl.addEventListener("pointerdown", show);
  svgEl.addEventListener("pointerleave", hide);
}
