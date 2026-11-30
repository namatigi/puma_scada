// Project-model helpers shared by the studio documents: element kinds and
// templates, id generation, optional-field handling, "where used" and quick
// local checks that run on every edit (the server re-validates on save).

import { tryCompile } from '../shared/expr.js';
import { listSymbols } from '../shared/symbols.js';

export const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

/** Every ElementKind of the Rust model, in ToolBox order. */
export const ELEMENT_KINDS = [
  { kind: 'label', title: 'Text', group: 'Basic Shapes', prefix: 'TextBox', icon: 'label' },
  { kind: 'display', title: 'Display / Edit', group: 'Controls', prefix: 'EditDisplay', icon: 'display' },
  { kind: 'button', title: 'Button', group: 'Controls', prefix: 'Button', icon: 'button' },
  { kind: 'pipeline', title: 'Pipeline', group: 'Basic Shapes', prefix: 'Pipeline', icon: 'pipeline' },
  { kind: 'symbol', title: 'Symbol', group: 'Basic Shapes', prefix: 'Symbol', icon: 'symbol' },
  { kind: 'trend', title: 'Trend / Data Analysis', group: 'Advanced', prefix: 'Trend', icon: 'trend' },
  { kind: 'history-table', title: 'Historical Log Viewer', group: 'Advanced', prefix: 'HistoricalViewer', icon: 'table' },
  { kind: 'alarm-list', title: 'Alarm Window', group: 'Advanced', prefix: 'AlarmWindow', icon: 'alarm' },
  { kind: 'shape', title: 'Shape', group: 'Basic Shapes', prefix: 'Shape', icon: 'shape' },
  { kind: 'image', title: 'Image', group: 'Basic Shapes', prefix: 'Image', icon: 'image' },
  { kind: 'gauge', title: 'Gauge', group: 'Gauges', prefix: 'Gauge', icon: 'gauge' },
  { kind: 'bar-graph', title: 'Bar Graph', group: 'Gauges', prefix: 'BarGraph', icon: 'bargraph' },
  { kind: 'chart', title: 'Chart', group: 'Gauges', prefix: 'Chart', icon: 'chart' },
  { kind: 'slider', title: 'Slider', group: 'Controls', prefix: 'Slider', icon: 'slider' },
  { kind: 'switch', title: 'Switch', group: 'Controls', prefix: 'Switch', icon: 'switch' },
  { kind: 'combo-box', title: 'Combo Box', group: 'Controls', prefix: 'ComboBox', icon: 'combo' },
  { kind: 'clock', title: 'Clock', group: 'Advanced', prefix: 'Clock', icon: 'clock' },
  { kind: 'alarm-banner', title: 'Alarm Banner', group: 'Advanced', prefix: 'AlarmBanner', icon: 'alarm' },
  { kind: 'embedded-screen', title: 'Embedded Screen', group: 'Advanced', prefix: 'EmbeddedScreen', icon: 'screen' },
];

export const KIND_INFO = Object.fromEntries(ELEMENT_KINDS.map((k) => [k.kind, k]));

/** Optional fields per kind: removed instead of saved as "" or null. */
const OPTIONAL = new Set(['tag', 'unit', 'format', 'fill', 'stroke', 'symbol', 'historian', 'area', 'output_dir', 'flow_color', 'flow_min', 'flow_reverse', 'step', 'on_text', 'off_text', 'radius', 'vertical', 'analog', 'fit', 'direction']);

/** A new element of `kind`, centred on (cx, cy) in screen units. */
export function newElement(kind, project, variant = null) {
  const historian = project?.data?.historian?.[0]?.name ?? project?.data?.logger?.[0]?.name ?? '';
  const t = 26;
  const templates = {
    label: { text: 'Text', w: 120, h: 30 },
    display: { format: '#0.00', w: 175, h: 50 },
    button: { text: 'Button', w: 160, h: 44 },
    pipeline: variant === 'elbow'
      ? { points: [[t / 2, 0], [t / 2, 120 - t / 2], [160, 120 - t / 2]], thickness: t, fill: '#EFEFF0', stroke: '#5E5E5E', w: 160, h: 120 }
      : variant === 'vertical'
        ? { points: [[t / 2, 0], [t / 2, 200]], thickness: t, fill: '#EFEFF0', stroke: '#5E5E5E', w: t, h: 200 }
        : { points: [[0, t / 2], [200, t / 2]], thickness: t, fill: '#EFEFF0', stroke: '#5E5E5E', w: 200, h: t },
    symbol: { symbol: variant ?? 'ball-valve', w: 90, h: 60 },
    trend: { tags: [], ...(historian ? { historian } : {}), span_s: 3600, w: 800, h: 400 },
    'history-table': { source: historian, w: 800, h: 300 },
    'alarm-list': { w: 900, h: 300 },
    shape: variant === 'ellipse' ? { shape: 'ellipse', w: 120, h: 120 }
      : variant === 'line' ? { shape: 'line', points: [[0, 0], [200, 0]], w: 200, h: 4 }
        : variant === 'polygon' ? { shape: 'polygon', points: [[60, 0], [120, 100], [0, 100]], w: 120, h: 100 }
          : { shape: 'rectangle', radius: 4, w: 160, h: 100 },
    image: { src: '', w: 200, h: 150 },
    gauge: { min: 0, max: 100, bands: [{ at: 0, color: '#2e7d32' }, { at: 80, color: '#f9a825' }, { at: 95, color: '#c62828' }], w: 220, h: 220 },
    'bar-graph': { min: 0, max: 100, w: 110, h: 260 },
    chart: { tags: [], min: 0, max: 100, w: 500, h: 300 },
    slider: { min: 0, max: 100, w: 260, h: 50 },
    switch: { on_text: 'On', off_text: 'Off', w: 140, h: 40 },
    'combo-box': { option: [{ value: '0', text: 'Off' }, { value: '1', text: 'On' }], w: 180, h: 36 },
    clock: { format: 'HH:mm:ss', w: 160, h: 44 },
    'alarm-banner': { w: 700, h: 36 },
    'embedded-screen': { screen: (project?.screens ?? []).find((x) => x.name !== project?.meta?.main_screen)?.name ?? '', w: 400, h: 300 },
  };
  const base = templates[kind];
  if (!base) throw new Error(`unknown element kind ${kind}`);
  const el = { id: '', kind, ...clone(base), x: 0, y: 0 };
  if (kind === 'symbol') {
    const def = listSymbols().find((s) => s.name === el.symbol);
    if (def) [el.w, el.h] = def.size;
  }
  return el;
}

/** Next free id like "EditDisplay12" on a screen. */
export function nextId(screen, prefix, taken = new Set()) {
  const used = new Set([...(screen.element ?? []).map((e) => e.id), ...taken]);
  let max = 0;
  const re = new RegExp(`^${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(\\d+)$`);
  for (const id of used) {
    const m = re.exec(id);
    if (m) max = Math.max(max, Number(m[1]));
  }
  let n = max + 1;
  while (used.has(`${prefix}${n}`)) n += 1;
  return `${prefix}${n}`;
}

export function prefixFor(el) {
  return KIND_INFO[el.kind]?.prefix ?? 'Element';
}

/** Sets a field, deleting optional ones when blank so the TOML stays clean. */
export function setField(obj, key, value) {
  if ((value === '' || value === null || value === undefined) && OPTIONAL.has(key)) delete obj[key];
  else if (value === undefined) delete obj[key];
  else obj[key] = value;
}

/** Tags an element refers to, with the role of each reference. */
export function elementRefs(el) {
  const out = [];
  if (el.tag && ['display', 'pipeline', 'symbol'].includes(el.kind)) {
    out.push({ tag: el.tag, role: el.kind === 'display' ? 'value' : el.kind === 'pipeline' ? 'flow animation' : 'symbol state' });
  }
  if (el.kind === 'trend') for (const t of el.tags ?? []) out.push({ tag: t, role: 'trend pen' });
  if (el.kind === 'chart') for (const t of el.tags ?? []) out.push({ tag: t, role: 'chart bar' });
  if (el.tag && ['gauge', 'bar-graph', 'slider', 'switch', 'combo-box'].includes(el.kind)) out.push({ tag: el.tag, role: KIND_INFO[el.kind]?.title?.toLowerCase() ?? el.kind });
  for (const c of el.on_click ?? []) {
    if (c.action === 'write-tag' && c.tag) out.push({ tag: c.tag, role: `on click: write (${c.mode ?? 'set'})` });
    if (c.action === 'report') for (const t of c.tags ?? []) out.push({ tag: t, role: `on click: report ${c.report}` });
  }
  for (const [name, src] of animationExpressions(el)) {
    for (const t of tryCompile(src).tags) out.push({ tag: t, role: `animation ${name}` });
  }
  return out;
}

/** [name, expression] of each animation an element has. */
export function animationExpressions(el) {
  const a = el.animation ?? {};
  return [
    ['visible', a.visible], ['blink', a.blink], ['enable', a.enable], ['colours', a.colors?.value], ['fill level', a.bar?.value],
    ['move', a.move?.value], ['size', a.scale?.value], ['rotate', a.rotate?.value], ['opacity', a.opacity?.value], ['text', a.text?.value],
  ].filter(([, x]) => typeof x === 'string' && x.trim());
}

/** `src` with the tag name `from` replaced by `to` (whole names only). */
export function renameInExpression(src, from, to) {
  const esc = from.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return src.replace(new RegExp(`(?<![\\p{L}\\p{N}_.])${esc}(?![\\p{L}\\p{N}_.])`, 'gu'), to);
}

function renameAnimationTag(el, from, to) {
  const a = el.animation;
  if (!a) return false;
  let hit = false;
  const sw = (src) => {
    const next = renameInExpression(src, from, to);
    if (next !== src) hit = true;
    return next;
  };
  for (const k of ['visible', 'blink', 'enable']) if (typeof a[k] === 'string') a[k] = sw(a[k]);
  for (const k of ['colors', 'bar', 'move', 'scale', 'rotate', 'opacity', 'text']) if (typeof a[k]?.value === 'string') a[k].value = sw(a[k].value);
  return hit;
}

/**
 * Every place a tag is used: screens, alarms, data loggers.
 * @returns {{kind:'element'|'alarm'|'logger', screen?:string, id:string, role:string}[]}
 */
export function whereUsed(project, tag) {
  const out = [];
  for (const s of project.screens ?? []) {
    for (const el of s.element ?? []) {
      for (const r of elementRefs(el)) if (r.tag === tag) out.push({ kind: 'element', screen: s.name, id: el.id, role: r.role });
    }
  }
  for (const a of project.alarms ?? []) if (a.tag === tag) out.push({ kind: 'alarm', id: a.name, role: `alarm (${a.when})` });
  for (const l of project.data?.logger ?? []) {
    for (const c of l.column ?? []) if (c.tag === tag) out.push({ kind: 'logger', id: l.name, role: `data logger column ${c.name}` });
  }
  for (const r of automationRefs(project)) if (r.tag === tag) out.push({ kind: 'automation', type: r.type, id: r.name, role: r.role });
  return out;
}

/** Tags used by automation.toml: events, their commands, recipe fields, report tags, schedule commands. */
export function automationRefs(project) {
  const a = project.automation ?? {};
  const out = [];
  const cmds = (type, name, list, what) => {
    for (const c of list ?? []) {
      if (c.action === 'write-tag' && c.tag) out.push({ type, name, tag: c.tag, role: `${what}: write (${c.mode ?? 'set'})` });
      if (c.action === 'report') for (const t of c.tags ?? []) out.push({ type, name, tag: t, role: `${what}: report ${c.report}` });
    }
  };
  for (const e of a.event ?? []) {
    out.push({ type: 'event', name: e.name, tag: e.tag, role: `event (${e.when})` });
    cmds('event', e.name, e.command, 'event');
  }
  for (const r of a.recipe ?? []) for (const f of r.field ?? []) out.push({ type: 'recipe', name: r.name, tag: f.tag, role: `recipe field ${f.name}` });
  for (const r of a.report ?? []) for (const t of r.tags ?? []) out.push({ type: 'report', name: r.name, tag: t, role: 'report' });
  for (const s of a.schedule ?? []) cmds('schedule', s.name, s.command, 'scheduler');
  return out;
}

/** Usage count per tag name, for the tag grid. */
export function usageCounts(project) {
  const counts = new Map();
  const bump = (t) => counts.set(t, (counts.get(t) ?? 0) + 1);
  for (const s of project.screens ?? []) for (const el of s.element ?? []) elementRefs(el).forEach((r) => bump(r.tag));
  for (const a of project.alarms ?? []) bump(a.tag);
  for (const l of project.data?.logger ?? []) for (const c of l.column ?? []) bump(c.tag);
  for (const r of automationRefs(project)) bump(r.tag);
  return counts;
}

/** Renames a tag everywhere in the working copy; returns the names of screens it touched. */
export function renameTagRefs(project, from, to) {
  const touched = new Set();
  for (const s of project.screens ?? []) {
    for (const el of s.element ?? []) {
      let hit = false;
      if (el.tag === from) { el.tag = to; hit = true; }
      if (renameAnimationTag(el, from, to)) hit = true;
      if (Array.isArray(el.tags)) el.tags = el.tags.map((t) => { if (t === from) { hit = true; return to; } return t; });
      for (const c of el.on_click ?? []) {
        if (c.tag === from) { c.tag = to; hit = true; }
        if (Array.isArray(c.tags)) c.tags = c.tags.map((t) => { if (t === from) { hit = true; return to; } return t; });
      }
      if (hit) touched.add(s.name);
    }
  }
  let alarms = false;
  for (const a of project.alarms ?? []) if (a.tag === from) { a.tag = to; alarms = true; }
  const automation = renameAutomationTag(project.automation, from, to);
  return { screens: [...touched], alarms, automation };
}

/** Renames a tag in automation.toml's working copy; answers whether anything changed. */
export function renameAutomationTag(a, from, to) {
  if (!a) return false;
  let hit = false;
  const swap = (t) => { if (t === from) { hit = true; return to; } return t; };
  const cmds = (list) => {
    for (const c of list ?? []) {
      if (c.tag !== undefined) c.tag = swap(c.tag);
      if (Array.isArray(c.tags)) c.tags = c.tags.map(swap);
    }
  };
  for (const e of a.event ?? []) { e.tag = swap(e.tag); cmds(e.command); }
  for (const r of a.recipe ?? []) for (const f of r.field ?? []) f.tag = swap(f.tag);
  for (const r of a.report ?? []) if (Array.isArray(r.tags)) r.tags = r.tags.map(swap);
  for (const s of a.schedule ?? []) cmds(s.command);
  return hit;
}

/** Renames open-screen targets; returns the screens it touched. */
export function renameScreenRefs(project, from, to) {
  const touched = new Set();
  for (const s of project.screens ?? []) {
    for (const el of s.element ?? []) {
      for (const c of el.on_click ?? []) {
        if (c.action === 'open-screen' && c.screen === from) { c.screen = to; touched.add(s.name); }
      }
      if (el.kind === 'embedded-screen' && el.screen === from) { el.screen = to; touched.add(s.name); }
    }
  }
  return [...touched];
}

const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;
export const isIdentifier = (s) => IDENT.test(s);
export const isScreenName = (s) => /^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(s) && !s.includes('..') && !s.endsWith('.') && s.length <= 100;

/**
 * Checks that run on every edit of a screen, before the server sees it.
 * Codes start with "L" (local) so they are not confused with server codes.
 */
export function localScreenChecks(project, screen) {
  const out = [];
  const file = `screens/${screen.name}.toml`;
  const tags = new Set((project.tags ?? []).map((t) => t.name));
  const screens = new Set((project.screens ?? []).map((s) => s.name));
  const ids = new Set();
  for (const el of screen.element ?? []) {
    const item = `element "${el.id}"`;
    if (!el.id) out.push({ severity: 'error', code: 'L032', file, item, message: 'element has no id' });
    else if (ids.has(el.id)) out.push({ severity: 'error', code: 'L032', file, item, message: 'element id is used twice on this screen' });
    ids.add(el.id);
    for (const r of elementRefs(el)) {
      if (!tags.has(r.tag)) out.push({ severity: 'error', code: 'L034', file, item, message: `tag "${r.tag}" (${r.role}) does not exist` });
    }
    for (const c of el.on_click ?? []) {
      if (c.action === 'open-screen' && !screens.has(c.screen)) out.push({ severity: 'error', code: 'L040', file, item, message: `open-screen target "${c.screen}" does not exist` });
    }
    if (el.kind === 'embedded-screen' && (!screens.has(el.screen) || el.screen === screen.name)) out.push({ severity: 'error', code: 'L108', file, item, message: el.screen === screen.name ? 'a screen cannot show itself' : `embedded screen "${el.screen}" does not exist` });
    if (el.kind === 'display' && !el.tag) out.push({ severity: 'warning', code: 'L038', file, item, message: 'display has no tag' });
    for (const [name, src] of animationExpressions(el)) {
      const c = tryCompile(src);
      if (c.error) out.push({ severity: 'error', code: 'L100', file, item, message: `animation ${name}: ${c.error.message}` });
    }
  }
  return out;
}

/** Parses a Problems "item" such as `element "X"` / `tag "Y"` into {type, name}. */
export function parseItem(item) {
  const m = /^(\w+)\s+"((?:[^"\\]|\\.)*)"/.exec(item ?? '');
  if (!m) return { type: item ?? '', name: '' };
  return { type: m[1], name: m[2].replace(/\\"/g, '"') };
}
