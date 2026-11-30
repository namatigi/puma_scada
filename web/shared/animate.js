// Object styles and animations (crates/model/src/animation.rs) for rendered
// elements. The renderer draws each element as an SVG group `g`; these
// functions colour it, and move, scale, rotate, fill, hide, blink, enable or
// re-text it from expressions over tag values.

import { s } from './svg.js';
import { tryCompile, truthy, toNum } from './expr.js';
import { formatValue } from './format.js';

/** Sets (or clears) a colour slot: fill, color (text) or stroke. */
export function setColour(g, slot, colour) {
  const cls = `mc-${slot}`;
  if (colour) {
    g.style.setProperty(`--mc-${slot}`, colour);
    g.classList.add(cls);
  } else {
    g.style.removeProperty(`--mc-${slot}`);
    g.classList.remove(cls);
  }
}

/** The element's static style: colours and line width (fonts are applied by each kind). */
export function applyStyle(g, el) {
  const st = el.style ?? {};
  setColour(g, 'fill', st.fill);
  setColour(g, 'color', st.color);
  setColour(g, 'stroke', st.stroke);
  if (st.stroke_width !== undefined) g.style.setProperty('--mc-stroke-width', String(st.stroke_width));
  if (st.font) g.setAttribute('font-family', st.font);
  if (st.italic) g.setAttribute('font-style', 'italic');
}

/** Font size / weight / alignment for a text node, from the element's style. */
export function styleText(text, el, { size, bold, width }) {
  const st = el.style ?? {};
  text.setAttribute('font-size', (st.font_size ?? size).toFixed?.(1) ?? String(st.font_size ?? size));
  const b = st.bold ?? bold;
  text.setAttribute('font-weight', b ? 700 : 400);
  if (st.align && width !== undefined) {
    const pad = 4;
    text.setAttribute('text-anchor', st.align === 'left' ? 'start' : st.align === 'right' ? 'end' : 'middle');
    text.setAttribute('x', st.align === 'left' ? pad : st.align === 'right' ? width - pad : width / 2);
  }
}

const fraction = (v, min, max) => {
  const n = toNum(v);
  if (n === null || !(max > min)) return null;
  return Math.max(0, Math.min(1, (n - min) / (max - min)));
};

/** Every tag the element's animations read. */
export function animationTags(el) {
  const out = new Set();
  const a = el.animation;
  if (!a) return out;
  for (const src of expressions(a)) tryCompile(src).tags.forEach((t) => out.add(t));
  return out;
}

function expressions(a) {
  return [a.visible, a.blink, a.enable, a.colors?.value, a.bar?.value, a.move?.value, a.scale?.value, a.rotate?.value, a.opacity?.value, a.text?.value].filter((x) => typeof x === 'string');
}

/** Problems in an element's animation expressions: [{name, message}]. */
export function animationErrors(el) {
  const a = el.animation ?? {};
  const out = [];
  const one = (name, src) => {
    if (typeof src !== 'string') return;
    const c = tryCompile(src);
    if (c.error) out.push({ name, message: c.error.message });
  };
  one('visible', a.visible); one('blink', a.blink); one('enable', a.enable);
  one('colors', a.colors?.value); one('bar', a.bar?.value); one('move', a.move?.value);
  one('scale', a.scale?.value); one('rotate', a.rotate?.value); one('opacity', a.opacity?.value); one('text', a.text?.value);
  return out;
}

/**
 * Starts the element's animations. Returns `{tags, update(values)}`:
 * `update` gets a Map tag -> sample whenever values change.
 * ctx: {placeTransform(el, extra), culture, textNode: () => SVGTextElement|null}
 */
export function createAnimator(el, g, ctx) {
  const a = el.animation;
  if (!a || !expressions(a).length) return null;
  const c = {};
  for (const key of ['visible', 'blink', 'enable']) if (a[key]) c[key] = tryCompile(a[key]);
  for (const key of ['colors', 'bar', 'move', 'scale', 'rotate', 'opacity', 'text']) if (a[key]?.value) c[key] = tryCompile(a[key].value);
  const broken = Object.entries(c).filter(([, x]) => x.error);
  for (const [k, x] of broken) console.warn(`[moviclone] ${el.id}: animation ${k}: ${x.error.message}`);
  const tags = new Set();
  Object.values(c).forEach((x) => x.tags.forEach((t) => tags.add(t)));

  let bar = null;
  if (a.bar) {
    bar = s('rect', { class: 'mc-anim-bar', fill: a.bar.color ?? 'var(--mc-bar, #3d8bfd)' });
    // Above the background, below texts.
    const firstText = g.querySelector('text');
    if (firstText && firstText.parentNode === g) g.insertBefore(bar, firstText);
    else g.appendChild(bar);
  }
  const text = ctx.textNode?.();
  const steps = [...(a.colors?.steps ?? [])].sort((p, q) => p.at - q.at);
  const target = a.colors?.target ?? 'fill';

  function update(values) {
    const get = (t) => {
      const sample = values.get(t);
      return sample && sample.q !== 'bad' ? sample.v : null;
    };
    const val = (key) => (c[key] && !c[key].error ? c[key].eval(get) : null);

    if (c.visible) g.classList.toggle('mc-hidden', !truthy(val('visible')));
    if (c.blink) g.classList.toggle('mc-blink', truthy(val('blink')));
    if (c.enable) {
      const on = truthy(val('enable'));
      g.classList.toggle('mc-disabled', !on);
      g.toggleAttribute('aria-disabled', !on);
    }
    if (c.colors) {
      const n = toNum(val('colors'));
      let colour = null;
      if (n !== null) for (const st of steps) if (n >= st.at) colour = st.color;
      setColour(g, target === 'text' ? 'color' : target, colour ?? (target === 'fill' ? el.style?.fill : target === 'text' ? el.style?.color : el.style?.stroke));
    }
    if (bar) {
      const f = fraction(val('bar'), a.bar.min ?? 0, a.bar.max ?? 100) ?? 0;
      const dir = a.bar.direction ?? 'up';
      const { w, h } = el;
      const attrs = dir === 'up' ? { x: 0, y: h * (1 - f), width: w, height: h * f }
        : dir === 'down' ? { x: 0, y: 0, width: w, height: h * f }
          : dir === 'right' ? { x: 0, y: 0, width: w * f, height: h }
            : { x: w * (1 - f), y: 0, width: w * f, height: h };
      for (const [k, v] of Object.entries(attrs)) bar.setAttribute(k, Math.max(0, v).toFixed(2));
    }
    if (c.move || c.scale || c.rotate) {
      const extra = { dx: 0, dy: 0, angle: 0, scale: 1 };
      if (c.move) {
        const f = fraction(val('move'), a.move.min ?? 0, a.move.max ?? 100) ?? 0;
        extra.dx = (a.move.dx ?? 0) * f;
        extra.dy = (a.move.dy ?? 0) * f;
      }
      if (c.rotate) {
        const f = fraction(val('rotate'), a.rotate.min ?? 0, a.rotate.max ?? 100);
        if (f !== null) extra.angle = a.rotate.from + (a.rotate.to - a.rotate.from) * f;
      }
      if (c.scale) {
        const f = fraction(val('scale'), a.scale.min ?? 0, a.scale.max ?? 100);
        if (f !== null) extra.scale = Math.max(0, a.scale.from + (a.scale.to - a.scale.from) * f);
      }
      g.setAttribute('transform', ctx.placeTransform(el, extra));
    }
    if (c.opacity) {
      const f = fraction(val('opacity'), a.opacity.min ?? 0, a.opacity.max ?? 100);
      g.style.opacity = f === null ? '' : String(Math.max(0, Math.min(1, a.opacity.from + (a.opacity.to - a.opacity.from) * f)));
    }
    if (c.text && text) {
      const v = val('text');
      const map = a.text.map ?? {};
      const key = v === null || v === undefined ? null : typeof v === 'boolean' ? String(v) : typeof v === 'number' && Number.isInteger(v) ? String(v) : String(v);
      text.textContent = key !== null && key in map ? map[key] : v === null ? '—' : formatValue(v, { format: a.text.format, culture: ctx.culture });
    }
  }
  return { tags, update, broken: broken.length > 0 };
}
