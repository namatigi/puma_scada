// More screen objects: shape, image, gauge, bar graph, slider, switch, combo
// box, clock, alarm banner, embedded screen and chart. Called by the renderer
// with its drawing context; each returns the element's SVG group and, for
// objects with live HTML parts, a widget the renderer positions and feeds.
//
//   const out = renderObject(el, ctx);   // {node, widget?, sink?, nested?}
//
// ctx: {g: baseGroup(el, cls), runtime, interactive, culture, tagsByName,
//       onCommand(cmd), view, project, nestedView(host, screen), alarms}

import { s, h } from './svg.js';
import { formatValue, toNumber, truthy, niceScale, formatTick } from './format.js';
import { mayOperate } from './access.js';
import { styleText } from './animate.js';

const PALETTE = ['#4f9dff', '#ffb74d', '#81c784', '#e57373', '#ba68c8', '#4dd0e1', '#fff176', '#a1887f'];

export const OBJECT_KINDS = new Set(['shape', 'image', 'gauge', 'bar-graph', 'slider', 'switch', 'combo-box', 'clock', 'alarm-banner', 'embedded-screen', 'chart']);

/** Tags an object reads or writes. */
export function objectTags(el) {
  if (el.kind === 'chart') return el.tags ?? [];
  if (['gauge', 'bar-graph', 'slider', 'switch', 'combo-box'].includes(el.kind)) return el.tag ? [el.tag] : [];
  return [];
}

const clamp01 = (x) => Math.max(0, Math.min(1, x));
const frac = (v, min, max) => (max > min ? clamp01((v - min) / (max - min)) : 0);
const bandColour = (bands, v, fallback) => {
  let c = fallback;
  for (const b of [...(bands ?? [])].sort((a, z) => a.at - z.at)) if (v >= b.at) c = b.color;
  return c;
};

/** Ticks from min to max inclusive, at a tidy step. */
export function scaleTicks(min, max, count = 6) {
  if (!(max > min)) return { ticks: [min], step: 1 };
  const { step } = niceScale(min, max, count);
  const ticks = [];
  const first = Math.ceil(min / step - 1e-9) * step;
  for (let v = first; v <= max + step * 1e-6; v += step) ticks.push(Number(v.toFixed(10)));
  // The ends are always labelled; a regular tick too close to one gives way.
  if (!ticks.length || Math.abs(ticks[0] - min) > step * 1e-6) {
    if (ticks.length && ticks[0] - min < step * 0.6) ticks.shift();
    ticks.unshift(min);
  }
  if (Math.abs(ticks[ticks.length - 1] - max) > step * 1e-6) {
    if (ticks.length > 1 && max - ticks[ticks.length - 1] < step * 0.6) ticks.pop();
    ticks.push(max);
  }
  return { ticks, step };
}

/** Decimals that suit a scale: none for wide ones, more for narrow ones. */
export function autoFormat(min, max) {
  const span = Math.abs(max - min);
  return span >= 100 ? '#0.0' : span >= 10 ? '#0.0' : span >= 1 ? '#0.00' : '#0.000';
}

function valueOf(sample) {
  if (!sample || sample.q === 'bad') return null;
  return toNumber(sample.v);
}

export function renderObject(el, ctx) {
  switch (el.kind) {
    case 'shape': return { node: shape(el, ctx) };
    case 'image': return { node: image(el, ctx) };
    case 'gauge': return gauge(el, ctx);
    case 'bar-graph': return barGraph(el, ctx);
    case 'slider': return slider(el, ctx);
    case 'switch': return toggleSwitch(el, ctx);
    case 'combo-box': return comboBox(el, ctx);
    case 'clock': return clock(el, ctx);
    case 'alarm-banner': return alarmBanner(el, ctx);
    case 'embedded-screen': return embedded(el, ctx);
    case 'chart': return chart(el, ctx);
    default: return null;
  }
}

// ---------------------------------------------------------------- shape
function shape(el, ctx) {
  const g = ctx.g(el);
  const pts = (el.points ?? []).filter((p) => Array.isArray(p) && p.length >= 2);
  const cls = 'mc-shape-body mc-fillable mc-strokable';
  let body;
  switch (el.shape) {
    case 'ellipse':
      body = s('ellipse', { class: cls, cx: el.w / 2, cy: el.h / 2, rx: el.w / 2, ry: el.h / 2 });
      break;
    case 'line':
      body = s('polyline', { class: `${cls} mc-shape-line`, points: pts.map((p) => p.join(',')).join(' '), fill: 'none' });
      break;
    case 'polygon':
      body = s('polygon', { class: cls, points: pts.map((p) => p.join(',')).join(' ') });
      break;
    default:
      body = s('rect', { class: cls, width: el.w, height: el.h, rx: el.radius ?? 0 });
  }
  g.appendChild(body);
  if (el.text) {
    const size = Math.max(8, Math.min(28, el.h * 0.32));
    const t = s('text', { class: 'mc-shape-text', x: el.w / 2, y: el.h / 2, 'text-anchor': 'middle', 'dominant-baseline': 'central' }, ctx.tr ? ctx.tr(el.text) : el.text);
    styleText(t, el, { size, bold: false, width: el.w });
    g.appendChild(t);
  }
  return g;
}

// ---------------------------------------------------------------- image
const SAFE_SRC = /^(https?:\/\/|data:image\/|\/|\.{0,2}\/?[\w-])/i;
function image(el, ctx) {
  const g = ctx.g(el);
  const src = String(el.src ?? '').trim();
  if (!src || /^javascript:/i.test(src) || !SAFE_SRC.test(src)) {
    g.append(s('rect', { class: 'mc-image-missing', width: el.w, height: el.h }), s('text', { class: 'mc-ph-label', x: el.w / 2, y: el.h / 2, 'text-anchor': 'middle', 'dominant-baseline': 'central', 'font-size': 12 }, 'Image'));
    return g;
  }
  const par = el.fit === 'stretch' ? 'none' : el.fit === 'cover' ? 'xMidYMid slice' : 'xMidYMid meet';
  const clip = `mc-clip-${Math.random().toString(36).slice(2, 9)}`;
  g.append(
    s('clipPath', { id: clip }, s('rect', { width: el.w, height: el.h })),
    s('image', { href: src, width: el.w, height: el.h, preserveAspectRatio: par, 'clip-path': `url(#${clip})` }),
  );
  return g;
}

// ---------------------------------------------------------------- gauge
function gauge(el, ctx) {
  const g = ctx.g(el);
  const min = el.min ?? 0;
  const max = el.max ?? 100;
  const r = Math.min(el.w, el.h) / 2 - 2;
  const cx = el.w / 2;
  const cy = el.h / 2;
  const a0 = 135; // degrees, clockwise from +x: dial from 135° to 405°
  const sweep = 270;
  const ang = (v) => ((a0 + sweep * frac(v, min, max)) * Math.PI) / 180;
  const pt = (a, rr) => [cx + rr * Math.cos(a), cy + rr * Math.sin(a)];
  const arc = (v1, v2, rr) => {
    const [x1, y1] = pt(ang(v1), rr);
    const [x2, y2] = pt(ang(v2), rr);
    const large = (frac(v2, min, max) - frac(v1, min, max)) * sweep > 180 ? 1 : 0;
    return `M${x1},${y1}A${rr},${rr} 0 ${large} 1 ${x2},${y2}`;
  };
  g.appendChild(s('circle', { class: 'mc-gauge-face mc-fillable mc-strokable', cx, cy, r }));
  const bandW = Math.max(3, r * 0.09);
  const sorted = [...(el.bands ?? [])].sort((a, b) => a.at - b.at);
  sorted.forEach((b, i) => {
    const from = Math.max(min, b.at);
    const to = Math.min(max, sorted[i + 1]?.at ?? max);
    if (to > from) g.appendChild(s('path', { d: arc(from, to, r * 0.82), stroke: b.color, 'stroke-width': bandW, fill: 'none', class: 'mc-gauge-band' }));
  });
  if (!sorted.length) g.appendChild(s('path', { d: arc(min, max, r * 0.82), class: 'mc-gauge-track', 'stroke-width': bandW, fill: 'none' }));
  const { ticks, step } = scaleTicks(min, max, Math.max(3, Math.round(r / 18)));
  const fs = Math.max(7, r * 0.11);
  for (const t of ticks) {
    const a = ang(t);
    const [x1, y1] = pt(a, r * 0.92);
    const [x2, y2] = pt(a, r * 0.74);
    const [lx, ly] = pt(a, r * 0.6);
    g.append(
      s('line', { class: 'mc-gauge-tick', x1, y1, x2, y2 }),
      s('text', { class: 'mc-gauge-label', x: lx, y: ly, 'text-anchor': 'middle', 'dominant-baseline': 'central', 'font-size': fs.toFixed(1) }, formatTick(t, step)),
    );
  }
  const needle = s('g', { class: 'mc-gauge-needle' },
    s('path', { d: `M${cx - r * 0.04},${cy}L${cx},${cy - r * 0.035}L${cx + r * 0.78},${cy}L${cx},${cy + r * 0.035}Z` }),
    s('circle', { cx, cy, r: r * 0.07 }));
  const value = s('text', { class: 'mc-gauge-value', x: cx, y: cy + r * 0.68, 'text-anchor': 'middle', 'dominant-baseline': 'central', 'font-size': (r * 0.19).toFixed(1) });
  const unit = el.unit ? s('text', { class: 'mc-gauge-unit', x: cx, y: cy + r * 0.86, 'text-anchor': 'middle', 'dominant-baseline': 'central', 'font-size': (r * 0.1).toFixed(1) }, el.unit) : null;
  g.append(needle, value);
  if (unit) g.appendChild(unit);
  const paint = (sample) => {
    const v = valueOf(sample);
    const a = ((v === null ? ang(min) : ang(v)) * 180) / Math.PI;
    needle.setAttribute('transform', `rotate(${a.toFixed(2)} ${cx} ${cy})`);
    value.textContent = v === null ? '—' : formatValue(v, { format: el.format ?? autoFormat(min, max), culture: ctx.culture });
    g.classList.toggle('mc-q-bad', sample?.q === 'bad');
  };
  paint(ctx.runtime ? null : { v: (min + max) / 2, q: 'good' });
  return { node: g, update: el.tag ? (vals) => { if (vals.has(el.tag)) paint(vals.get(el.tag)); } : null };
}

// ---------------------------------------------------------------- bar graph
function barGraph(el, ctx) {
  const g = ctx.g(el);
  const min = el.min ?? 0;
  const max = el.max ?? 100;
  const dir = el.direction ?? 'up';
  const vertical = dir === 'up' || dir === 'down';
  const scaleW = vertical ? Math.min(46, el.w * 0.4) : 0;
  const scaleH = vertical ? 0 : Math.min(24, el.h * 0.4);
  const valueH = Math.min(22, el.h * 0.16);
  const bx = scaleW;
  const by = vertical ? 0 : 0;
  const bw = el.w - scaleW;
  const bh = el.h - scaleH - (vertical ? valueH : 0);
  g.appendChild(s('rect', { class: 'mc-bar-track mc-fillable mc-strokable', x: bx, y: by, width: Math.max(0, bw), height: Math.max(0, bh), rx: 2 }));
  const bar = s('rect', { class: 'mc-bar-fill', x: bx, y: by, width: 0, height: 0, rx: 2 });
  g.appendChild(bar);
  const { ticks, step } = scaleTicks(min, max, vertical ? Math.max(3, Math.round(bh / 40)) : Math.max(3, Math.round(bw / 70)));
  const fs = 10;
  for (const t of ticks) {
    const f = frac(t, min, max);
    if (vertical) {
      const y = dir === 'up' ? by + bh * (1 - f) : by + bh * f;
      g.append(s('line', { class: 'mc-gauge-tick', x1: bx - 6, y1: y, x2: bx, y2: y }),
        s('text', { class: 'mc-gauge-label', x: bx - 9, y, 'text-anchor': 'end', 'dominant-baseline': 'central', 'font-size': fs }, formatTick(t, step)));
    } else {
      const x = dir === 'right' ? bx + bw * f : bx + bw * (1 - f);
      g.append(s('line', { class: 'mc-gauge-tick', x1: x, y1: bh, x2: x, y2: bh + 5 }),
        s('text', { class: 'mc-gauge-label', x, y: bh + 15, 'text-anchor': 'middle', 'dominant-baseline': 'central', 'font-size': fs }, formatTick(t, step)));
    }
  }
  const value = s('text', {
    class: 'mc-bar-value', x: vertical ? bx + bw / 2 : bx + bw / 2, y: vertical ? bh + valueH / 2 + 2 : bh / 2,
    'text-anchor': 'middle', 'dominant-baseline': 'central', 'font-size': Math.max(9, Math.min(16, valueH * 0.8)).toFixed(1),
  });
  g.appendChild(value);
  const paint = (sample) => {
    const v = valueOf(sample);
    const f = v === null ? 0 : frac(v, min, max);
    const a = dir === 'up' ? { x: bx, y: by + bh * (1 - f), width: bw, height: bh * f }
      : dir === 'down' ? { x: bx, y: by, width: bw, height: bh * f }
        : dir === 'right' ? { x: bx, y: by, width: bw * f, height: bh }
          : { x: bx + bw * (1 - f), y: by, width: bw * f, height: bh };
    for (const [k, x] of Object.entries(a)) bar.setAttribute(k, Math.max(0, x).toFixed(2));
    bar.style.fill = bandColour(el.bands, v ?? -Infinity, '') || '';
    value.textContent = v === null ? '—' : `${formatValue(v, { format: el.format ?? autoFormat(min, max), culture: ctx.culture })}${el.unit ? ` ${el.unit}` : ''}`;
    g.classList.toggle('mc-q-bad', sample?.q === 'bad');
  };
  paint(ctx.runtime ? null : { v: min + (max - min) * 0.6, q: 'good' });
  return { node: g, update: el.tag ? (vals) => { if (vals.has(el.tag)) paint(vals.get(el.tag)); } : null };
}

// ---------------------------------------------------------------- slider
function slider(el, ctx) {
  const g = ctx.g(el, ctx.runtime && ctx.interactive ? 'mc-operable' : '');
  const min = el.min ?? 0;
  const max = el.max ?? 100;
  const vertical = Boolean(el.vertical);
  const pad = 14;
  const len = (vertical ? el.h : el.w) - pad * 2;
  const across = vertical ? el.w : el.h;
  const mid = across / 2;
  const track = vertical
    ? s('line', { class: 'mc-slider-track', x1: mid, y1: pad, x2: mid, y2: el.h - pad })
    : s('line', { class: 'mc-slider-track', x1: pad, y1: mid * 0.8, x2: el.w - pad, y2: mid * 0.8 });
  const filled = s('line', { class: 'mc-slider-fill' });
  const thumb = s('circle', { class: 'mc-slider-thumb mc-fillable', r: Math.max(6, Math.min(12, across * 0.22)) });
  const label = s('text', { class: 'mc-slider-value', 'text-anchor': 'middle', 'dominant-baseline': 'central', 'font-size': Math.max(9, Math.min(14, across * 0.24)).toFixed(1) });
  g.append(s('rect', { class: 'mc-hit', width: el.w, height: el.h, fill: 'transparent' }), track, filled, thumb, label);
  const snap = (v) => {
    const st = el.step > 0 ? el.step : null;
    const x = st ? min + Math.round((v - min) / st) * st : v;
    return Math.max(min, Math.min(max, Number(x.toFixed(10))));
  };
  let shown = null;
  const place = (v) => {
    const f = v === null ? 0 : frac(v, min, max);
    if (vertical) {
      const y = el.h - pad - len * f;
      thumb.setAttribute('cx', mid); thumb.setAttribute('cy', y);
      for (const [k, x] of Object.entries({ x1: mid, y1: el.h - pad, x2: mid, y2: y })) filled.setAttribute(k, x);
      label.setAttribute('x', mid); label.setAttribute('y', Math.max(8, y - 16));
    } else {
      const x = pad + len * f;
      thumb.setAttribute('cx', x); thumb.setAttribute('cy', mid * 0.8);
      for (const [k, v2] of Object.entries({ x1: pad, y1: mid * 0.8, x2: x, y2: mid * 0.8 })) filled.setAttribute(k, v2);
      label.setAttribute('x', Math.min(el.w - 14, Math.max(14, x))); label.setAttribute('y', Math.min(el.h - 6, mid * 0.8 + across * 0.38));
    }
    label.textContent = v === null ? '—' : formatValue(v, { culture: ctx.culture, format: el.step && el.step < 1 ? '#0.0##' : '#0.##' });
  };
  let dragging = false;
  const paint = (sample) => {
    shown = valueOf(sample);
    if (!dragging) place(shown);
  };
  paint(ctx.runtime ? null : { v: (min + max) / 2, q: 'good' });
  if (ctx.runtime && ctx.interactive && el.tag) {
    const at = (e) => {
      const r = g.getBoundingClientRect();
      // Rotation aside, the group's box maps the element linearly.
      const f = vertical ? 1 - (e.clientY - r.top - (pad / el.h) * r.height) / (r.height * (len / el.h)) : (e.clientX - r.left - (pad / el.w) * r.width) / (r.width * (len / el.w));
      return snap(min + clamp01(f) * (max - min));
    };
    let pending = null;
    g.addEventListener('pointerdown', (e) => {
      if (g.classList.contains('mc-disabled')) return;
      if (!mayOperate(`change ${el.tag}`)) return;
      e.stopPropagation();
      dragging = true;
      g.setPointerCapture?.(e.pointerId);
      pending = at(e);
      place(pending);
    });
    g.addEventListener('pointermove', (e) => { if (dragging) { pending = at(e); place(pending); } });
    const end = () => {
      if (!dragging) return;
      dragging = false;
      if (pending !== null && pending !== shown) ctx.onCommand({ action: 'write-tag', tag: el.tag, value: String(pending), mode: 'set' }, { element: el, view: ctx.view });
      else place(shown);
    };
    g.addEventListener('pointerup', end);
    g.addEventListener('pointercancel', () => { dragging = false; place(shown); });
    g.setAttribute('tabindex', '0');
    g.setAttribute('role', 'slider');
    g.setAttribute('aria-label', el.tag);
    g.addEventListener('keydown', (e) => {
      const st = el.step > 0 ? el.step : (max - min) / 100;
      const d = { ArrowRight: st, ArrowUp: st, ArrowLeft: -st, ArrowDown: -st }[e.key];
      if (d === undefined || shown === null) return;
      e.preventDefault();
      if (!mayOperate(`change ${el.tag}`)) return;
      ctx.onCommand({ action: 'write-tag', tag: el.tag, value: String(snap(shown + d)), mode: 'set' }, { element: el, view: ctx.view });
    });
  }
  return { node: g, update: el.tag ? (vals) => { if (vals.has(el.tag)) paint(vals.get(el.tag)); } : null };
}

// ---------------------------------------------------------------- switch
function toggleSwitch(el, ctx) {
  const g = ctx.g(el, ctx.runtime && ctx.interactive ? 'mc-operable' : '');
  const th = Math.min(el.h, el.w * 0.55);
  const tw = Math.min(el.w, th * 1.9);
  const hasText = Boolean(el.on_text || el.off_text);
  const tx = hasText ? 0 : (el.w - tw) / 2;
  const ty = (el.h - th) / 2;
  const track = s('rect', { class: 'mc-switch-track mc-fillable', x: tx, y: ty, width: tw, height: th, rx: th / 2 });
  const knob = s('circle', { class: 'mc-switch-knob', cy: el.h / 2, r: th * 0.4 });
  const text = hasText ? s('text', { class: 'mc-switch-text', x: tw + 8, y: el.h / 2, 'dominant-baseline': 'central', 'font-size': Math.max(9, Math.min(18, th * 0.5)).toFixed(1) }) : null;
  g.append(s('rect', { class: 'mc-hit', width: el.w, height: el.h, fill: 'transparent' }), track, knob);
  if (text) g.appendChild(text);
  const paint = (sample) => {
    const on = sample ? truthy(sample.v) : false;
    g.classList.toggle('mc-on', on);
    g.classList.toggle('mc-q-bad', sample?.q === 'bad');
    knob.setAttribute('cx', on ? tx + tw - th / 2 : tx + th / 2);
    const tr = ctx.tr ?? ((x) => x);
    if (text) text.textContent = tr(on ? el.on_text ?? 'On' : el.off_text ?? 'Off');
  };
  paint(ctx.runtime ? null : { v: true, q: 'good' });
  if (ctx.runtime && ctx.interactive && el.tag) {
    g.setAttribute('tabindex', '0');
    g.setAttribute('role', 'switch');
    g.setAttribute('aria-label', el.tag);
    const flip = (e) => {
      e.stopPropagation();
      ctx.onCommand({ action: 'write-tag', tag: el.tag, value: '1', mode: 'toggle' }, { element: el, view: ctx.view });
    };
    g.addEventListener('click', flip);
    g.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); flip(e); } });
  }
  return { node: g, update: el.tag ? (vals) => { if (vals.has(el.tag)) paint(vals.get(el.tag)); } : null };
}

// ---------------------------------------------------------------- combo box
function comboBox(el, ctx) {
  const g = ctx.g(el);
  const options = el.option ?? [];
  const label = (o) => (ctx.tr ? ctx.tr(o.text ?? o.value) : o.text ?? o.value);
  g.appendChild(s('rect', { class: 'mc-combo-face mc-fillable mc-strokable', width: el.w, height: el.h, rx: 3 }));
  const text = s('text', { class: 'mc-combo-text', x: 8, y: el.h / 2, 'dominant-baseline': 'central', 'font-size': Math.max(9, Math.min(18, el.h * 0.42)).toFixed(1) }, options[0] ? label(options[0]) : '(no entries)');
  g.append(text, s('path', { class: 'mc-combo-arrow', d: `M${el.w - 18},${el.h / 2 - 3}l5,6l5,-6` }));
  if (!ctx.runtime || !ctx.interactive) return { node: g };
  const select = h('select', { class: 'mc-combo-select', 'aria-label': el.tag ?? el.id },
    h('option', { value: '', text: '—', disabled: true }), ...options.map((o) => h('option', { value: o.value, text: label(o) })));
  const host = h('div', { class: 'mc-widget mc-widget-combo', 'data-id': el.id }, select);
  select.addEventListener('change', () => {
    const v = select.value;
    if (!el.tag || !mayOperate(`change ${el.tag}`) || g.classList.contains('mc-disabled')) { paint(last); return; }
    ctx.onCommand({ action: 'write-tag', tag: el.tag, value: v, mode: 'set' }, { element: el, view: ctx.view });
  });
  let last = null;
  const paint = (sample) => {
    last = sample;
    const v = sample?.v;
    const hit = options.find((o) => String(o.value) === String(v) || (toNumber(o.value) !== null && toNumber(o.value) === toNumber(v)));
    select.value = hit ? hit.value : '';
    text.textContent = hit ? label(hit) : v === undefined || v === null ? '—' : String(v);
  };
  return { node: g, widget: { el, host, widget: { pushValues: (vals) => { if (el.tag && vals.has(el.tag)) paint(vals.get(el.tag)); }, destroy() {} } } };
}

// ---------------------------------------------------------------- clock
const pad2 = (n) => String(n).padStart(2, '0');
export function formatClock(d, fmt = 'HH:mm:ss') {
  const map = { yyyy: d.getFullYear(), MM: pad2(d.getMonth() + 1), dd: pad2(d.getDate()), HH: pad2(d.getHours()), mm: pad2(d.getMinutes()), ss: pad2(d.getSeconds()) };
  return fmt.replace(/yyyy|MM|dd|HH|mm|ss/g, (k) => String(map[k]));
}

function clock(el, ctx) {
  const g = ctx.g(el);
  let tick;
  if (el.analog) {
    const r = Math.min(el.w, el.h) / 2 - 2;
    const cx = el.w / 2;
    const cy = el.h / 2;
    g.appendChild(s('circle', { class: 'mc-clock-face mc-fillable mc-strokable', cx, cy, r }));
    for (let i = 0; i < 12; i += 1) {
      const a = (i / 12) * 2 * Math.PI;
      g.appendChild(s('line', { class: 'mc-clock-mark', x1: cx + Math.sin(a) * r * 0.82, y1: cy - Math.cos(a) * r * 0.82, x2: cx + Math.sin(a) * r * 0.94, y2: cy - Math.cos(a) * r * 0.94 }));
    }
    const hand = (cls, len, w) => s('line', { class: cls, x1: cx, y1: cy, x2: cx, y2: cy - r * len, 'stroke-width': w });
    const hh = hand('mc-clock-hand', 0.5, Math.max(2, r * 0.06));
    const mm = hand('mc-clock-hand', 0.75, Math.max(1.5, r * 0.04));
    const ss = hand('mc-clock-second', 0.85, Math.max(1, r * 0.015));
    g.append(hh, mm, ss, s('circle', { class: 'mc-clock-hub', cx, cy, r: r * 0.05 }));
    tick = () => {
      const d = new Date();
      hh.setAttribute('transform', `rotate(${(d.getHours() % 12) * 30 + d.getMinutes() * 0.5} ${cx} ${cy})`);
      mm.setAttribute('transform', `rotate(${d.getMinutes() * 6 + d.getSeconds() * 0.1} ${cx} ${cy})`);
      ss.setAttribute('transform', `rotate(${d.getSeconds() * 6} ${cx} ${cy})`);
    };
  } else {
    g.appendChild(s('rect', { class: 'mc-hit mc-fillable mc-strokable', width: el.w, height: el.h, fill: 'transparent', rx: 3 }));
    const t = s('text', { class: 'mc-clock-text', x: el.w / 2, y: el.h / 2, 'text-anchor': 'middle', 'dominant-baseline': 'central' });
    styleText(t, el, { size: Math.max(9, Math.min(40, el.h * 0.55)), bold: true, width: el.w });
    g.appendChild(t);
    tick = () => { t.textContent = formatClock(new Date(), el.format || 'HH:mm:ss'); };
  }
  tick();
  return { node: g, timer: tick };
}

// ---------------------------------------------------------------- alarm banner
function alarmBanner(el, ctx) {
  const g = ctx.g(el, ctx.runtime && ctx.interactive ? 'mc-operable' : '');
  const box = s('rect', { class: 'mc-banner-box mc-fillable mc-strokable', width: el.w, height: el.h, rx: 3 });
  const text = s('text', { class: 'mc-banner-text', x: 10, y: el.h / 2, 'dominant-baseline': 'central', 'font-size': Math.max(9, Math.min(18, el.h * 0.45)).toFixed(1) }, ctx.runtime ? 'No active alarms' : 'Alarm banner: newest active alarm');
  const count = s('text', { class: 'mc-banner-count', x: el.w - 10, y: el.h / 2, 'text-anchor': 'end', 'dominant-baseline': 'central', 'font-size': Math.max(9, Math.min(16, el.h * 0.4)).toFixed(1) });
  g.append(box, text, count);
  const setAlarms = (list) => {
    const active = (list ?? []).filter((a) => (!el.area || a.area === el.area) && ['active-unacked', 'active-acked', 'cleared-unacked'].includes(a.state));
    active.sort((a, b) => (b.since ?? 0) - (a.since ?? 0));
    const top = active[0];
    g.dataset.severity = top?.severity ?? '';
    g.classList.toggle('mc-banner-unacked', active.some((a) => a.state.endsWith('unacked')));
    text.textContent = top ? `${top.message || top.name}` : 'No active alarms';
    count.textContent = active.length > 1 ? `+${active.length - 1}` : '';
  };
  if (ctx.runtime && ctx.interactive) {
    g.addEventListener('click', (e) => { e.stopPropagation(); ctx.onCommand({ action: 'open-alarms', area: el.area }, { element: el, view: ctx.view }); });
  }
  return { node: g, sink: { setAlarms } };
}

// ---------------------------------------------------------------- embedded screen
function embedded(el, ctx) {
  const g = ctx.g(el);
  const target = ctx.project?.screens?.find((x) => x.name === el.screen);
  g.appendChild(s('rect', { class: 'mc-embed-frame', width: el.w, height: el.h }));
  if (!target || (ctx.depth ?? 0) >= 3 || !ctx.runtime) {
    const msg = !target ? `Screen ${el.screen ?? '?'} not found` : ctx.runtime ? 'Nested too deep' : `Embedded screen · ${el.screen}`;
    g.appendChild(s('rect', { class: 'mc-ph-row', x: 6, y: 6, width: Math.max(0, el.w - 12), height: Math.max(0, el.h - 12) }));
    g.appendChild(s('text', { class: 'mc-ph-label', x: el.w / 2, y: el.h / 2, 'text-anchor': 'middle', 'dominant-baseline': 'central', 'font-size': Math.max(12, Math.min(28, el.h / 10)) }, msg));
    return { node: g };
  }
  const host = h('div', { class: `mc-widget mc-widget-embed${ctx.runtime ? '' : ' mc-embed-design'}`, 'data-id': el.id });
  const view = ctx.nestedView(host, target);
  return { node: g, widget: { el, host, widget: { pushValues: (vals) => view.update(vals), setAlarms: (a) => view.setAlarms(a), destroy: () => view.destroy() } }, nested: view };
}

// ---------------------------------------------------------------- chart
function chart(el, ctx) {
  const g = ctx.g(el);
  const tags = el.tags ?? [];
  const min = el.min ?? 0;
  const max = el.max ?? 100;
  const left = Math.min(50, el.w * 0.14);
  const bottom = Math.min(34, el.h * 0.18);
  const top = 10;
  const pw = el.w - left - 10;
  const ph = el.h - bottom - top;
  g.appendChild(s('rect', { class: 'mc-chart-bg mc-fillable mc-strokable', width: el.w, height: el.h, rx: 3 }));
  const { ticks, step } = scaleTicks(min, max, Math.max(3, Math.round(ph / 40)));
  for (const t of ticks) {
    const y = top + ph * (1 - frac(t, min, max));
    g.append(s('line', { class: 'mc-chart-grid', x1: left, y1: y, x2: left + pw, y2: y }),
      s('text', { class: 'mc-gauge-label', x: left - 6, y, 'text-anchor': 'end', 'dominant-baseline': 'central', 'font-size': 10 }, formatTick(t, step)));
  }
  const n = Math.max(1, tags.length);
  const slot = pw / n;
  const bw = slot * 0.6;
  const bars = tags.map((tag, i) => {
    const x = left + slot * i + (slot - bw) / 2;
    const rect = s('rect', { class: 'mc-chart-bar', x, width: bw, y: top + ph, height: 0, fill: PALETTE[i % PALETTE.length] });
    const val = s('text', { class: 'mc-chart-value', x: x + bw / 2, y: top + ph - 8, 'text-anchor': 'middle', 'font-size': 10 });
    const def = ctx.tagsByName.get(tag);
    const fs = Math.max(8, Math.min(11, slot / 9));
    const room = Math.max(4, Math.floor((slot - 6) / (fs * 0.55)));
    const full = def?.description || tag;
    const name = s('text', { class: 'mc-chart-name', x: x + bw / 2, y: top + ph + bottom / 2, 'text-anchor': 'middle', 'dominant-baseline': 'central', 'font-size': fs.toFixed(1) }, full.length > room ? `${full.slice(0, room - 1)}…` : full);
    name.appendChild(s('title', {}, tag));
    g.append(rect, val, name);
    return { tag, rect, val };
  });
  const paint = (b, sample) => {
    const v = valueOf(sample);
    const f = v === null ? 0 : frac(v, min, max);
    b.rect.setAttribute('y', (top + ph * (1 - f)).toFixed(2));
    b.rect.setAttribute('height', (ph * f).toFixed(2));
    b.val.setAttribute('y', (top + ph * (1 - f) - 6).toFixed(2));
    b.val.textContent = v === null ? '—' : `${formatValue(v, { culture: ctx.culture, format: '#0.##' })}${el.unit ? ` ${el.unit}` : ''}`;
  };
  if (!ctx.runtime) bars.forEach((b, i) => paint(b, { v: min + (max - min) * (0.35 + 0.15 * (i % 4)), q: 'good' }));
  else bars.forEach((b) => paint(b, null));
  return { node: g, update: (vals) => { for (const b of bars) if (vals.has(b.tag)) paint(b, vals.get(b.tag)); } };
}
