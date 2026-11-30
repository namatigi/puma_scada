// Property rows for the screen editor: the screen itself when nothing is
// selected, otherwise every field of the selected element(s) with kind-specific
// editors. Multi-selection shows the fields all selected kinds share.

import { h, iconButton, tagInput } from './ui.js';
import { listSymbols } from '../shared/symbols.js';
import { setField, isIdentifier, KIND_INFO, clone } from './model.js';
import { tidy } from './geometry.js';
import { tryCompile } from '../shared/expr.js';

const FORMATS = ['#0', '#0.0', '#0.00', '#0.000', '#0.000000', '#,##0', '#,##0.00', '0.0%', 'F2', 'N0', 'N2', 'E3'];
const MODES = ['set', 'toggle', 'increase', 'decrease', 'pulse'];

/** Who has which field: [key, kinds or '*'] */
const FIELDS = {
  text: ['label', 'button', 'shape'],
  symbol: ['symbol'],
  editable: ['display'],
  source: ['history-table'],
  area: ['alarm-list', 'alarm-banner'],
  historian: ['trend'],
  span_s: ['trend'],
  tag: ['display', 'pipeline', 'symbol', 'gauge', 'bar-graph', 'slider', 'switch', 'combo-box'],
  tags: ['trend', 'chart'],
  unit: ['display', 'gauge', 'bar-graph', 'chart'],
  format: ['display', 'gauge', 'bar-graph'],
  fill: ['pipeline'],
  stroke: ['pipeline'],
  thickness: ['pipeline'],
  points: ['pipeline', 'shape'],
  flow_color: ['pipeline'],
  flow_min: ['pipeline'],
  flow_reverse: ['pipeline'],
};

const has = (kinds, key) => kinds.every((k) => FIELDS[key].includes(k));

/**
 * @param {object} ctx {store, editor, commands, openScreen}
 * @returns {{id, title, subtitle, rows}}
 */
export function screenTarget(ctx) {
  const { store, editor } = ctx;
  const els = editor.selectedElements();
  if (!els.length) return screenRows(ctx);
  const kinds = [...new Set(els.map((e) => e.kind))];
  const one = els.length === 1 ? els[0] : null;
  const val = (k) => {
    const vs = new Set(els.map((e) => JSON.stringify(e[k] ?? null)));
    return vs.size === 1 ? { value: els[0][k], mixed: false } : { value: undefined, mixed: true };
  };
  const set = (key, label, conv = (v) => v) => (v) => {
    editor.editElements(`Set ${label}`, (el) => setField(el, key, conv(v)));
  };
  const historians = store.project.data?.historian?.map((x) => x.name) ?? [];
  const loggers = store.project.data?.logger?.map((x) => x.name) ?? [];
  const rows = [];
  const push = (r) => rows.push(r);

  // General
  push({
    key: 'id', label: 'Name', cat: 'General', type: one ? 'text' : 'readonly', value: one ? one.id : `${els.length} objects`,
    desc: 'Unique name of the object on this screen. Problems and the Objects list refer to it.',
    onChange: (v) => renameElement(ctx, one, v),
  });
  push({ key: 'kind', label: 'Object type', cat: 'General', type: 'readonly', value: kinds.map((k) => KIND_INFO[k]?.title ?? k).join(', '), desc: 'Element kind in the project model.' });
  if (has(kinds, 'text')) push({ key: 'text', label: 'Text', cat: 'General', type: 'text', ...val('text'), desc: 'Text shown on the label or button.', onChange: set('text', 'text') });
  if (has(kinds, 'symbol')) {
    const lib = listSymbols();
    const options = ['', ...lib.map((s) => s.name)];
    push({
      key: 'symbol', label: 'Symbol', cat: 'General', type: 'text', ...val('symbol'), datalist: options.filter(Boolean),
      desc: `Library symbol (${lib.map((s) => s.name).join(', ')}), optionally with inline parameters such as coriolis-meter?product=%23FF4D4D. Imported names stay as movicon:<Name> until mapped.`,
      onChange: set('symbol', 'symbol', (v) => v.trim()),
    });
  }
  if (has(kinds, 'editable')) push({ key: 'editable', label: 'Operator input', cat: 'General', type: 'bool', ...val('editable'), desc: 'Operators can type a new value into the display (the tag must be writable).', onChange: set('editable', 'operator input', (v) => (v ? true : undefined)) });
  if (has(kinds, 'source')) push({ key: 'source', label: 'Data source', cat: 'General', type: 'enum', options: ['', ...new Set([...historians, ...loggers])], ...val('source'), desc: 'Historian or data logger whose recorded rows the table shows.', onChange: set('source', 'data source') });
  if (has(kinds, 'area')) push({ key: 'area', label: 'Alarm area', cat: 'General', type: 'text', ...val('area'), placeholder: '(all areas)', datalist: [...new Set(store.project.alarms.map((a) => a.area).filter(Boolean))], desc: 'Show only alarms of this area; blank shows all.', onChange: set('area', 'alarm area', (v) => v.trim()) });
  if (has(kinds, 'historian')) push({ key: 'historian', label: 'Historian', cat: 'General', type: 'enum', options: ['', ...historians], ...val('historian'), desc: 'Historian the trend reads past values from.', onChange: set('historian', 'historian') });
  if (has(kinds, 'span_s')) push({ key: 'span_s', label: 'Time span (s)', cat: 'General', type: 'number', integer: true, min: 1, ...val('span_s'), desc: 'Visible time window in seconds.', onChange: set('span_s', 'time span') });

  pushObjectRows(ctx, els, push, val, set);

  // Tag
  if (has(kinds, 'tag')) {
    push({
      key: 'tag', label: 'Tag', cat: 'Tag', type: 'tag', ...val('tag'),
      desc: kinds.includes('display') ? 'Tag whose value the display shows (and writes, when operator input is on).'
        : kinds.some((k) => ['slider', 'switch', 'combo-box'].includes(k)) ? 'Tag the object shows and operators change (needs a writable tag).'
          : 'Tag that drives the object (pipeline flow, symbol state, gauge or bar value).',
      onChange: set('tag', 'tag', (v) => v.trim()),
    });
  }
  if (has(kinds, 'flow_color')) {
    push({ key: 'flow_color', label: 'Flow colour', cat: 'Animations', type: 'colour', ...val('flow_color'), placeholder: '#7FD0FF', desc: 'Colour of the moving dashes while the pipe flows: the product colour (Gasoline #FF4D4D, Jet A-1 #F4F4F4, Gasoil #555555, HFO #151515).', onChange: set('flow_color', 'flow colour') });
    push({ key: 'flow_min', label: 'Flowing above', cat: 'Animations', type: 'number', ...val('flow_min'), placeholder: '0', desc: 'The pipe animates while the tag is above this value (for example 1 mTon/hr, so a meter at standstill does not animate). Blank: any non-zero value.', onChange: set('flow_min', 'flow threshold', (v) => (v === '' || v === null || Number.isNaN(v) ? undefined : v)) });
    push({ key: 'flow_reverse', label: 'Reverse direction', cat: 'Animations', type: 'bool', ...val('flow_reverse'), desc: 'Product moves against the drawing direction of the points (first point to last).', onChange: set('flow_reverse', 'flow direction', (v) => (v ? true : undefined)) });
  }
  if (has(kinds, 'tags') && one) {
    push({ key: 'tags', label: one.kind === 'chart' ? 'Bars' : 'Pens', cat: 'Tag', type: 'custom', wide: true, desc: one.kind === 'chart' ? 'Tags shown as bars, left to right.' : 'Tags drawn as pens, in legend order.', render: () => pensEditor(ctx, one) });
  }

  // Style
  if (has(kinds, 'unit')) push({ key: 'unit', label: 'Unit', cat: 'Style', type: 'text', ...val('unit'), datalist: unitsInProject(store.project), desc: 'Engineering unit shown right of the value.', onChange: set('unit', 'unit', (v) => v.trim()) });
  if (has(kinds, 'format')) push({ key: 'format', label: 'Format', cat: 'Style', type: 'text', ...val('format'), datalist: FORMATS, desc: '.NET numeric format: # and 0 placeholders, decimals, grouping, %, E+0, or standard F2 / N0.', onChange: set('format', 'format', (v) => v.trim()) });
  if (has(kinds, 'fill')) push({ key: 'fill', label: 'Fill colour', cat: 'Style', type: 'colour', ...val('fill'), placeholder: '#EFEFF0', desc: 'Pipe body colour.', onChange: set('fill', 'fill colour') });
  if (has(kinds, 'stroke')) push({ key: 'stroke', label: 'Edge colour', cat: 'Style', type: 'colour', ...val('stroke'), placeholder: '#5E5E5E', desc: 'Pipe outline colour.', onChange: set('stroke', 'edge colour') });
  if (has(kinds, 'thickness')) push({ key: 'thickness', label: 'Pipe size', cat: 'Style', type: 'number', min: 1, ...val('thickness'), desc: 'Pipe diameter in screen units (Petrogas uses about 26).', onChange: set('thickness', 'pipe size') });

  pushStyleRows(ctx, els, push);

  // Layout
  const geo = (key, label, desc, extra = {}) => push({
    key, label, cat: 'Layout', type: 'number', ...val(key), desc, ...extra,
    onChange: (v) => editor.editElements(`Set ${label}`, (el) => {
      if (key === 'rotation') { el.rotation = ((v % 360) + 360) % 360; if (!el.rotation) delete el.rotation; return; }
      if ((key === 'w' || key === 'h') && (el.kind === 'pipeline' || el.kind === 'shape') && el.points) {
        const nw = key === 'w' ? v : el.w;
        const nh = key === 'h' ? v : el.h;
        el.points = el.points.map(([x, y]) => [tidy(x * (el.w ? nw / el.w : 1)), tidy(y * (el.h ? nh / el.h : 1))]);
      }
      el[key] = v;
    }),
  });
  geo('x', 'Left', 'Distance from the left edge of the screen.');
  geo('y', 'Top', 'Distance from the top edge of the screen.');
  geo('w', 'Width', 'Object width.', { min: 1 });
  geo('h', 'Height', 'Object height.', { min: 1 });
  geo('rotation', 'Rotation (°)', 'Clockwise rotation about the object centre, in degrees. Drag the yellow handle on the canvas; 15° steps unless Shift is held.');
  if (has(kinds, 'points') && one) {
    push({
      key: 'points', label: 'Points', cat: 'Layout', type: 'textarea', value: (one.points ?? []).map((p) => p.join(', ')).join('\n'),
      desc: 'Polyline points relative to the object, one "x, y" pair per line.',
      onChange: (text) => {
        const pts = parsePoints(text);
        if (!pts) return false;
        editor.editElements('Set points', (el) => { el.points = pts; });
        return true;
      },
    });
  }

  // Animations from the tag binding (displays, pipelines, symbols) ...
  if (one && animationOf(one) !== 'none') {
    push({ key: 'anim', label: 'Tag binding', cat: 'Animations', type: 'readonly', value: animationOf(one), desc: 'What the tag binding animates: value for displays, flow for pipelines, state for symbols.' });
  }
  // ... and the object animations from expressions.
  pushAnimationRows(ctx, els, push);

  // Access level
  push({
    key: 'access', label: 'Access level', cat: 'User Access', type: 'enum', options: [{ value: '', label: 'operator (default)' }, 'viewer', 'operator', 'engineer', 'admin'],
    ...val('access'),
    desc: 'The least role that may click this object or type into it at runtime. Viewer: anyone signed in (e.g. navigation buttons). Writes to tags still need an operator on the server.',
    onChange: set('access', 'access level', (v) => v || undefined),
  });

  // Commands
  if (one) push({ key: 'on_click', label: 'On click', cat: 'Commands', type: 'custom', wide: true, desc: 'Commands run in order when an operator clicks the object at runtime.', render: () => commandsEditor(ctx, one) });
  else push({ key: 'on_click', label: 'On click', cat: 'Commands', type: 'readonly', value: '(select one object)', desc: 'Commands are edited per object.' });

  return {
    id: `${editor.part}|${els.map((e) => e.id).join(',')}`,
    title: one ? one.id : `${els.length} objects`,
    subtitle: kinds.map((k) => KIND_INFO[k]?.title ?? k).join(', '),
    rows,
  };
}

function screenRows(ctx) {
  const { store, editor } = ctx;
  const scr = editor.screen();
  const edit = (label, fn) => store.edit(editor.part, label, fn);
  const isMain = store.project.meta.main_screen === scr.name;
  return {
    id: `${editor.part}|screen`,
    title: scr.name,
    subtitle: 'Screen',
    rows: [
      { key: 'name', label: 'Name', cat: 'General', type: 'readonly', value: scr.name, desc: 'Rename the screen from the Project Explorer (F2); references are updated.' },
      { key: 'main', label: 'Startup screen', cat: 'General', type: 'bool', value: isMain, desc: 'Screen the runtime shows first (project settings).', onChange: (v) => store.edit('meta', 'Startup screen', (m) => { if (v) m.main_screen = scr.name; else if (m.main_screen === scr.name) delete m.main_screen; }) },
      { key: 'count', label: 'Objects', cat: 'General', type: 'readonly', value: String(scr.element.length) },
      { key: 'legacy_id', label: 'Imported id', cat: 'General', type: 'readonly', value: scr.legacy_id ?? '', desc: 'Identifier in the Movicon project this screen was imported from.' },
      { key: 'width', label: 'Width', cat: 'Layout', type: 'number', min: 1, value: scr.width, desc: 'Screen width in screen units.', onChange: (v) => (v > 0 ? edit('Screen width', (s) => { s.width = v; }) : false) },
      { key: 'height', label: 'Height', cat: 'Layout', type: 'number', min: 1, value: scr.height, desc: 'Screen height in screen units.', onChange: (v) => (v > 0 ? edit('Screen height', (s) => { s.height = v; }) : false) },
      { key: 'background', label: 'Background', cat: 'Style', type: 'colour', value: scr.background ?? '', placeholder: '#3F3F3F', desc: 'CSS colour or linear-gradient(top, bottom), e.g. linear-gradient(#6E7072, #282526).', onChange: (v) => edit('Background', (s) => setField(s, 'background', v || undefined)) },
      { key: 'popup', label: 'Opens as', cat: 'Style', type: 'readonly', value: popupHint(store.project, scr), desc: 'Screens under half the startup screen open as floating panels in the HMI.' },
    ],
  };
}

function popupHint(project, scr) {
  const main = project.screens.find((s) => s.name === project.meta.main_screen);
  if (!main || main.name === scr.name) return 'full screen';
  const smaller = scr.width < main.width / 2 || scr.height < main.height / 2;
  return smaller && scr.width * scr.height < (main.width * main.height) / 2 ? 'floating panel' : 'full screen';
}

export function animationOf(el) {
  if (['gauge', 'bar-graph', 'slider', 'switch', 'combo-box'].includes(el.kind)) return el.tag ? `Value ← ${el.tag}` : 'none (no tag)';
  if (el.kind === 'chart') return `${(el.tags ?? []).length} bar(s)`;
  if (el.kind === 'display') return el.tag ? `Value ← ${el.tag}` : 'none (no tag)';
  if (el.kind === 'pipeline') return el.tag ? `Flow ← ${el.tag}${Number.isFinite(el.flow_min) ? ` > ${el.flow_min}` : ''}${el.flow_color ? ` (${el.flow_color})` : ''}` : 'none';
  if (el.kind === 'symbol') return el.tag ? `State ← ${el.tag}` : 'static';
  if (el.kind === 'trend') return `${(el.tags ?? []).length} pen(s)`;
  return 'none';
}

function renameElement(ctx, el, v) {
  const id = String(v).trim();
  if (!el || id === el.id) return true;
  const scr = ctx.editor.screen();
  if (!id || !/^[A-Za-z0-9_.-]+$/.test(id)) { ctx.store.log(`Invalid object name "${id}": use letters, digits, '_', '-' or '.'`, 'warn'); return false; }
  if (scr.element.some((e) => e.id === id)) { ctx.store.log(`Object name "${id}" is already used on ${scr.name}`, 'warn'); return false; }
  ctx.store.edit(ctx.editor.part, `Rename ${el.id}`, (s) => {
    const target = s.element.find((e) => e.id === el.id);
    if (target) target.id = id;
  });
  ctx.editor.select([id]);
  return true;
}

export function parsePoints(text) {
  const pts = [];
  for (const line of text.split(/[\n;]+/)) {
    const t = line.trim();
    if (!t) continue;
    const m = /^\[?\s*(-?[\d.]+(?:e-?\d+)?)\s*[, ]\s*(-?[\d.]+(?:e-?\d+)?)\s*\]?,?$/i.exec(t);
    if (!m) return null;
    pts.push([Number(m[1]), Number(m[2])]);
  }
  return pts.length >= 2 && pts.every((p) => p.every(Number.isFinite)) ? pts : null;
}

function unitsInProject(project) {
  const set = new Set();
  for (const s of project.screens) for (const el of s.element ?? []) if (el.unit) set.add(el.unit);
  return [...set].sort();
}

function pensEditor(ctx, el) {
  const { store, editor } = ctx;
  const tags = () => store.project.tags;
  const wrap = h('div', { class: 'st-cmds' });
  const list = el.tags ?? [];
  list.forEach((t, i) => {
    const input = tagInput({
      value: t, tags, allowNone: false,
      onChange: (v) => editor.editElements('Set pen', (e) => { e.tags = (e.tags ?? []).map((x, j) => (j === i ? v : x)).filter(Boolean); }),
    });
    const up = iconButton('chevron-down', 'Move up', () => editor.editElements('Move pen', (e) => { if (i > 0) [e.tags[i - 1], e.tags[i]] = [e.tags[i], e.tags[i - 1]]; }));
    up.querySelector('svg').style.transform = 'rotate(180deg)';
    const del = iconButton('delete', 'Remove pen', () => editor.editElements('Remove pen', (e) => { e.tags.splice(i, 1); }));
    wrap.appendChild(h('div', { class: 'st-cmd', style: { gridTemplateColumns: '1fr auto auto' } }, input, up, del));
  });
  const add = h('button', { class: 'st-btn add', type: 'button', text: '+ Add pen' });
  add.addEventListener('click', async () => {
    const { pickTag } = await import('./ui.js');
    const t = await pickTag(add, tags(), { allowNone: false, filter: (x) => x.type !== 'string' && x.type !== 'bool' });
    if (t) editor.editElements('Add pen', (e) => { e.tags = [...(e.tags ?? []), t]; });
  });
  wrap.appendChild(add);
  return wrap;
}

/** On-click command list editor: add, remove, reorder, kind-specific fields. */
export function commandsEditor(ctx, el) {
  const { editor } = ctx;
  return commandListEditor(ctx, el.on_click ?? [], (label, next) => editor.editElements(label, (e) => {
    if (next.length) e.on_click = next; else delete e.on_click;
  }));
}

/** Report names: layouts in automation.toml and names listed in project.toml. */
export function reportNames(project) {
  return [...new Set([...(project.automation?.report ?? []).map((r) => r.name), ...(project.meta.reports ?? [])])];
}

const RECIPE_OPS = ['show', 'apply', 'save-current'];

/**
 * Command list editor. `save(label, next)` stores the new list.
 * opts.actions: the actions offered (events and schedules run on the server,
 * where open-screen and show do nothing).
 */
export function commandListEditor(ctx, list, save, { actions = ['open-screen', 'write-tag', 'report', 'recipe'] } = {}) {
  const { store } = ctx;
  const cmds = clone(list ?? []);
  const wrap = h('div', { class: 'st-cmds' });
  const field = (label, input) => [h('label', { text: label }), input];
  const choices = (values, current) => {
    const sel = h('select', {}, ...values.map((v) => h('option', { value: v, text: v })));
    if (current !== undefined && !values.includes(current)) sel.appendChild(h('option', { value: current ?? '', text: `${current ?? ''} (missing)` }));
    sel.value = current ?? '';
    return sel;
  };
  cmds.forEach((c, i) => {
    const update = (patch, label = 'Edit command') => {
      const next = clone(cmds);
      next[i] = { ...next[i], ...patch };
      for (const [k, v] of Object.entries(patch)) if (v === undefined || v === '') delete next[i][k];
      save(label, next);
    };
    const action = choices(actions.includes(c.action) ? actions : [...actions, c.action], c.action);
    action.addEventListener('change', () => {
      const next = clone(cmds);
      next[i] = defaultCommand(action.value, store.project);
      save('Change command', next);
    });
    const rows = [...field('Action', action)];
    if (c.action === 'open-screen') {
      const scr = choices(store.project.screens.map((s) => s.name), c.screen);
      scr.addEventListener('change', () => update({ screen: scr.value }));
      const go = iconButton('screen', 'Open this screen', () => ctx.openScreen?.(c.screen));
      rows.push(...field('Screen', h('div', { class: 'st-picker' }, scr, go)));
    } else if (c.action === 'write-tag') {
      rows.push(...field('Tag', tagInput({ value: c.tag ?? '', tags: () => store.project.tags, allowNone: false, onChange: (v) => update({ tag: v }) })));
      const value = h('input', { type: 'text', value: c.value ?? '', spellcheck: 'false' });
      value.addEventListener('change', () => update({ value: value.value }));
      rows.push(...field('Value', value));
      const mode = h('select', {}, ...MODES.map((m) => h('option', { value: m, text: m })));
      mode.value = c.mode ?? 'set';
      mode.addEventListener('change', () => update({ mode: mode.value === 'set' ? undefined : mode.value }));
      rows.push(...field('Mode', mode));
    } else if (c.action === 'report') {
      const rep = choices(reportNames(store.project), c.report);
      rep.addEventListener('change', () => update({ report: rep.value }));
      rows.push(...field('Report', rep));
      const tags = h('input', { type: 'text', value: (c.tags ?? []).join(', '), placeholder: '(the report’s own tags)', spellcheck: 'false' });
      tags.addEventListener('change', () => update({ tags: tags.value.split(/[\s,]+/).filter(Boolean) }));
      rows.push(...field('Tags', tags));
    } else if (c.action === 'recipe') {
      const rec = choices((store.project.automation?.recipe ?? []).map((r) => r.name), c.recipe);
      rec.addEventListener('change', () => update({ recipe: rec.value }));
      rows.push(...field('Recipe', rec));
      const op = choices(RECIPE_OPS, c.op ?? 'show');
      op.addEventListener('change', () => update({ op: op.value === 'show' ? undefined : op.value, set: op.value === 'show' ? undefined : c.set ?? 'Default' }));
      rows.push(...field('Do', op));
      if ((c.op ?? 'show') !== 'show') {
        const set = h('input', { type: 'text', value: c.set ?? '', placeholder: 'value set name', spellcheck: 'false' });
        set.addEventListener('change', () => update({ set: set.value.trim() }));
        rows.push(...field('Set', set));
      }
    }
    const move = (d) => {
      const j = i + d;
      if (j < 0 || j >= cmds.length) return;
      const next = clone(cmds);
      [next[i], next[j]] = [next[j], next[i]];
      save('Reorder commands', next);
    };
    const up = iconButton('chevron-down', 'Move up', () => move(-1));
    up.querySelector('svg').style.transform = 'rotate(180deg)';
    const down = iconButton('chevron-down', 'Move down', () => move(1));
    const del = iconButton('delete', 'Remove command', () => save('Remove command', cmds.filter((_, j) => j !== i)));
    rows.push(h('div', { class: 'bar' }, h('span', { text: `#${i + 1}`, style: { marginRight: 'auto', color: 'var(--st-faint)' } }), up, down, del));
    wrap.appendChild(h('div', { class: 'st-cmd' }, ...rows));
  });
  const add = h('button', { class: 'st-btn add', type: 'button', text: '+ Add command' });
  add.addEventListener('click', () => save('Add command', [...cmds, defaultCommand(actions[0], store.project)]));
  wrap.appendChild(add);
  return wrap;
}

function defaultCommand(action, project) {
  if (action === 'open-screen') return { action, screen: project.meta.main_screen ?? project.screens[0]?.name ?? '' };
  if (action === 'write-tag') return { action, tag: project.tags.find((t) => t.access && t.access !== 'read')?.name ?? project.tags[0]?.name ?? '', value: '1' };
  if (action === 'recipe') return { action, recipe: project.automation?.recipe?.[0]?.name ?? '' };
  return { action: 'report', report: reportNames(project)[0] ?? '' };
}

// ---------------------------------------------------------------- shapes, images, gauges, controls

function parseSteps(text, ctx, what) {
  const list = [];
  for (const line of text.split('\n').map((l) => l.trim()).filter(Boolean)) {
    const m = /^(-?[\d.]+(?:e-?\d+)?)\s*[=:]\s*(.+)$/i.exec(line);
    if (!m || !Number.isFinite(Number(m[1]))) { ctx.store.log(`${what}: "${line}" is not "value = colour"`, 'warn'); return null; }
    list.push({ at: Number(m[1]), color: m[2].trim() });
  }
  return list.sort((a, b) => a.at - b.at);
}

function pushObjectRows(ctx, els, push, val, set) {
  const { editor, store } = ctx;
  const kinds = [...new Set(els.map((e) => e.kind))];
  const only = (...ks) => kinds.every((k) => ks.includes(k));
  const one = els.length === 1 ? els[0] : null;
  const num = (key, label, desc, extra = {}) => push({ key, label, cat: 'General', type: 'number', ...val(key), desc, ...extra, onChange: set(key, label.toLowerCase(), (v) => (v === undefined || Number.isNaN(v) ? undefined : v)) });

  if (only('shape')) {
    push({ key: 'shape', label: 'Shape', cat: 'General', type: 'enum', options: ['rectangle', 'ellipse', 'line', 'polygon'], ...val('shape'), desc: 'Rectangle, ellipse, line or polygon. Lines and polygons use Points (Layout).',
      onChange: (v) => editor.editElements('Set shape', (el) => {
        el.shape = v;
        if ((v === 'line' || v === 'polygon') && !(el.points?.length >= (v === 'line' ? 2 : 3))) el.points = v === 'line' ? [[0, el.h / 2], [el.w, el.h / 2]] : [[el.w / 2, 0], [el.w, el.h], [0, el.h]];
        if (v === 'rectangle' || v === 'ellipse') delete el.points;
      }) });
    if (kinds.length === 1 && els.every((e) => e.shape === 'rectangle')) num('radius', 'Corner radius', 'Rounded corners of the rectangle.', { min: 0, optional: true });
  }
  if (only('image')) {
    push({ key: 'src', label: 'Source', cat: 'General', type: 'text', ...val('src'), placeholder: 'https://… or /images/tank.png', desc: 'Picture address: an http(s) URL, a path served by the runtime’s web folder, or a file you choose below (stored in the screen).', onChange: set('src', 'image', (v) => v.trim()) });
    if (one) push({ key: 'src_file', label: 'From file', cat: 'General', type: 'custom', desc: 'Stores a PNG, JPEG, SVG or WebP picture (up to 300 KB) inside the screen file.', render: () => imagePicker(ctx, one) });
    push({ key: 'fit', label: 'Fit', cat: 'General', type: 'enum', options: [{ value: '', label: 'contain' }, 'cover', 'stretch'], ...((x) => ({ ...x, value: x.value ?? '' }))(val('fit')), desc: 'Contain: whole picture, keeps proportions. Cover: fills the object, may crop. Stretch: fills, distorts.', onChange: set('fit', 'fit', (v) => v || undefined) });
  }
  if (only('gauge', 'bar-graph', 'chart', 'slider')) {
    num('min', 'Minimum', 'Value at the start of the scale.');
    num('max', 'Maximum', 'Value at the end of the scale.');
  }
  if (only('slider')) {
    num('step', 'Step', 'Values snap to multiples of this; blank: any value.', { optional: true, min: 0 });
    push({ key: 'vertical', label: 'Vertical', cat: 'General', type: 'bool', ...val('vertical'), desc: 'Slide up and down instead of left and right.', onChange: set('vertical', 'vertical', (v) => v || undefined) });
  }
  if (only('bar-graph')) {
    push({ key: 'direction', label: 'Direction', cat: 'General', type: 'enum', options: [{ value: '', label: 'up' }, 'down', 'left', 'right'], ...((x) => ({ ...x, value: x.value ?? '' }))(val('direction')), desc: 'Which way the bar grows.', onChange: set('direction', 'direction', (v) => v || undefined) });
  }
  if (only('gauge', 'bar-graph')) {
    const b = val('bands');
    push({ key: 'bands', label: 'Bands', cat: 'Style', type: 'textarea', mixed: b.mixed, value: (b.value ?? []).map((x) => `${x.at} = ${x.color}`).join('\n'),
      desc: 'One "value = colour" per line: coloured ranges on the gauge scale; the bar takes the colour of the last band its value reaches.',
      onChange: (text) => {
        const list = parseSteps(text, ctx, 'Bands');
        if (!list) return false;
        editor.editElements('Set bands', (el) => { if (list.length) el.bands = list; else delete el.bands; });
        return true;
      } });
  }
  if (only('switch')) {
    push({ key: 'on_text', label: 'On text', cat: 'General', type: 'text', ...val('on_text'), placeholder: 'On', desc: 'Text next to the switch while it is on (blank on both: no text).', onChange: set('on_text', 'on text') });
    push({ key: 'off_text', label: 'Off text', cat: 'General', type: 'text', ...val('off_text'), placeholder: 'Off', desc: 'Text while it is off.', onChange: set('off_text', 'off text') });
  }
  if (only('combo-box')) {
    const o = val('option');
    push({ key: 'option', label: 'Entries', cat: 'General', type: 'textarea', mixed: o.mixed, value: (o.value ?? []).map((x) => (x.text ? `${x.value} = ${x.text}` : x.value)).join('\n'),
      desc: 'One entry per line: "value = text" (or just a value). Choosing an entry writes its value to the tag.',
      onChange: (text) => {
        const list = text.split('\n').map((l) => l.trim()).filter(Boolean).map((l) => {
          const i = l.indexOf('=');
          return i > 0 ? { value: l.slice(0, i).trim(), text: l.slice(i + 1).trim() } : { value: l };
        });
        editor.editElements('Set entries', (el) => { el.option = list; });
        return true;
      } });
  }
  if (only('clock')) {
    push({ key: 'format', label: 'Format', cat: 'General', type: 'text', ...val('format'), datalist: ['HH:mm:ss', 'HH:mm', 'dd/MM/yyyy', 'dd/MM/yyyy HH:mm:ss', 'yyyy-MM-dd HH:mm'], placeholder: 'HH:mm:ss', desc: 'yyyy MM dd HH mm ss, any other characters as typed.', onChange: set('format', 'format', (v) => v.trim()) });
    push({ key: 'analog', label: 'Analog', cat: 'General', type: 'bool', ...val('analog'), desc: 'A clock face with hands instead of digits.', onChange: set('analog', 'analog', (v) => v || undefined) });
  }
  if (only('embedded-screen')) {
    const own = editor.screen().name;
    push({ key: 'screen', label: 'Screen', cat: 'General', type: 'enum', options: store.project.screens.map((x) => x.name).filter((n) => n !== own), ...val('screen'), desc: 'Screen drawn inside this object, scaled to fit, with its own live values and buttons.', onChange: set('screen', 'embedded screen') });
  }
}

function imagePicker(ctx, el) {
  const input = h('input', { type: 'file', accept: 'image/png,image/jpeg,image/svg+xml,image/webp,image/gif' });
  input.addEventListener('change', () => {
    const f = input.files?.[0];
    if (!f) return;
    if (f.size > 300 * 1024) { ctx.store.log(`${f.name} is ${Math.round(f.size / 1024)} KB; pictures stored in a screen may be up to 300 KB (use a URL for larger ones)`, 'warn'); return; }
    const r = new FileReader();
    r.onload = () => ctx.editor.editElements('Set image', (x) => { if (x.id === el.id) x.src = String(r.result); });
    r.readAsDataURL(f);
  });
  return input;
}

// ---------------------------------------------------------------- style and animations

/** {value, mixed} of a nested field (`style.font`, `animation.bar.max`). */
function nestedVal(els, path) {
  const get = (el) => path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), el);
  const vs = new Set(els.map((e) => JSON.stringify(get(e) ?? null)));
  return vs.size === 1 ? { value: get(els[0]), mixed: false } : { value: undefined, mixed: true };
}

/** Sets a nested field; empty values are removed, and so are tables left empty. */
function setNested(el, path, v) {
  const keys = path.split('.');
  const chain = [el];
  let o = el;
  for (const k of keys.slice(0, -1)) {
    if (o[k] === undefined || o[k] === null || typeof o[k] !== 'object') o[k] = {};
    o = o[k];
    chain.push(o);
  }
  const last = keys[keys.length - 1];
  if (v === undefined || v === null || v === '' || (typeof v === 'number' && Number.isNaN(v))) delete o[last];
  else o[last] = v;
  for (let i = keys.length - 1; i >= 1; i -= 1) {
    if (Object.keys(chain[i]).length === 0) delete chain[i - 1][keys[i - 1]];
  }
}

const TEXT_KINDS = ['label', 'button', 'display', 'shape', 'switch', 'gauge', 'bar-graph', 'slider', 'combo-box', 'clock'];
const optional = (x) => ({ ...x, value: x.value ?? '' });

function pushStyleRows(ctx, els, push) {
  const { editor } = ctx;
  const kinds = [...new Set(els.map((e) => e.kind))];
  const textual = kinds.every((k) => TEXT_KINDS.includes(k));
  const row = (path, label, cat, type, desc, extra = {}) => push({
    key: path, label, cat, type, ...nestedVal(els, path), desc, ...extra,
    onChange: (v) => editor.editElements(`Set ${label.toLowerCase()}`, (el) => setNested(el, path, extra.conv ? extra.conv(v) : v)),
  });
  if (!kinds.includes('pipeline')) {
    row('style.fill', 'Background', 'Style', 'colour', 'Fill or background colour.', { placeholder: 'automatic' });
    row('style.stroke', 'Border colour', 'Style', 'colour', 'Border or line colour.', { placeholder: 'automatic' });
    row('style.stroke_width', 'Border width', 'Style', 'number', 'Border or line width.', { min: 0, optional: true, placeholder: 'automatic' });
  }
  if (!textual) return;
  row('style.font', 'Font family', 'Fonts', 'text', 'Font family; blank uses the theme font.', {
    placeholder: 'Segoe UI', datalist: ['Segoe UI', 'Arial', 'Calibri', 'Consolas', 'Tahoma', 'Verdana', 'Courier New', 'Times New Roman'], conv: (v) => v.trim(),
  });
  row('style.font_size', 'Font size', 'Fonts', 'number', 'Text size in screen units; blank sizes text from the object height.', { min: 1, optional: true, placeholder: 'automatic' });
  const bold = nestedVal(els, 'style.bold');
  push({
    key: 'style.bold', label: 'Bold', cat: 'Fonts', type: 'enum', options: [{ value: '', label: 'automatic' }, { value: 'true', label: 'bold' }, { value: 'false', label: 'normal' }],
    mixed: bold.mixed, value: bold.value === undefined ? '' : String(bold.value), desc: 'Bold text.',
    onChange: (v) => editor.editElements('Set bold', (el) => setNested(el, 'style.bold', v === '' ? undefined : v === 'true')),
  });
  row('style.italic', 'Italic', 'Fonts', 'bool', 'Italic text.', { conv: (v) => v || undefined });
  row('style.color', 'Text colour', 'Fonts', 'colour', 'Text colour.', { placeholder: 'automatic' });
  push({
    key: 'style.align', label: 'Alignment', cat: 'Fonts', type: 'enum', options: [{ value: '', label: 'automatic' }, 'left', 'center', 'right'],
    ...optional(nestedVal(els, 'style.align')), desc: 'Horizontal text alignment.',
    onChange: (v) => editor.editElements('Set alignment', (el) => setNested(el, 'style.align', v || undefined)),
  });
}

/** Checks an expression; logs why when it is wrong, warns about unknown tags. */
function exprOk(ctx, src, label) {
  if (!src.trim()) return true;
  const c = tryCompile(src);
  if (c.error) {
    ctx.store.log(`${label}: ${c.error.message}`, 'warn');
    return false;
  }
  const names = new Set(ctx.store.project.tags.map((t) => t.name));
  const missing = [...c.tags].filter((t) => !names.has(t));
  if (missing.length) ctx.store.log(`${label}: unknown tag(s) ${missing.join(', ')}`, 'warn');
  return true;
}

const EXPR_HINT = 'A tag name or a formula, e.g. FM_01_MassFlow > 1 and not FM_01_Alarm. Operators: and or not, == != < <= > >=, + - * / %, abs() min() max() round() clamp(). Blank: off.';

function pushAnimationRows(ctx, els, push) {
  const { editor } = ctx;
  const tags = ctx.store.project.tags.map((t) => t.name);
  const expr = (path, label, cat, desc) => push({
    key: path, label, cat, type: 'text', ...nestedVal(els, path), placeholder: '(off)', datalist: tags,
    desc: `${desc} ${EXPR_HINT}`,
    onChange: (v) => {
      if (!exprOk(ctx, v, label)) return false;
      editor.editElements(`Set ${label.toLowerCase()}`, (el) => setNested(el, path, v.trim()));
      return true;
    },
  });
  const num = (path, label, cat, desc, def) => push({
    key: path, label, cat, type: 'number', optional: true, placeholder: def === undefined ? '' : String(def), ...nestedVal(els, path), desc,
    onChange: (v) => editor.editElements(`Set ${label.toLowerCase()}`, (el) => {
      const group = path.split('.').slice(0, -1).join('.');
      if (!nestedVal([el], `${group}.value`).value) return;
      setNested(el, path, v);
    }),
  });
  // An animation with a range gets its required numbers when its expression is first set.
  const ranged = (name, cat, label, desc, required) => push({
    key: `animation.${name}.value`, label, cat, type: 'text', ...nestedVal(els, `animation.${name}.value`), placeholder: '(off)', datalist: tags,
    desc: `${desc} ${EXPR_HINT}`,
    onChange: (v) => {
      if (!exprOk(ctx, v, label)) return false;
      editor.editElements(`Set ${label.toLowerCase()}`, (el) => {
        if (!v.trim()) { setNested(el, `animation.${name}`, undefined); return; }
        el.animation ??= {};
        el.animation[name] = { ...required, ...(el.animation[name] ?? {}), value: v.trim() };
      });
      return true;
    },
  });
  const on = (name) => Boolean(nestedVal(els, `animation.${name}`).value);

  expr('animation.visible', 'Visible when', 'Visibility', 'The object is shown only while this is true.');
  expr('animation.blink', 'Blink when', 'Visibility', 'The object blinks while this is true.');
  expr('animation.enable', 'Enabled when', 'User Access', 'The object can be clicked or typed into only while this is true (otherwise greyed out).');

  ranged('colors', 'Colour', 'Colour from', 'Colour by thresholds of this value.', { steps: [{ at: 0, color: '#2e7d32' }, { at: 80, color: '#f9a825' }, { at: 95, color: '#c62828' }] });
  if (on('colors')) {
    push({
      key: 'animation.colors.target', label: 'Colours', cat: 'Colour', type: 'enum', options: [{ value: '', label: 'background' }, { value: 'text', label: 'text' }, { value: 'stroke', label: 'border' }],
      ...optional(nestedVal(els, 'animation.colors.target')), desc: 'Which colour the thresholds change.',
      onChange: (v) => editor.editElements('Set colour target', (el) => setNested(el, 'animation.colors.target', v || undefined)),
    });
    const steps = nestedVal(els, 'animation.colors.steps');
    push({
      key: 'animation.colors.steps', label: 'Thresholds', cat: 'Colour', type: 'textarea', mixed: steps.mixed,
      value: (steps.value ?? []).map((st) => `${st.at} = ${st.color}`).join('\n'),
      desc: 'One "value = colour" per line, lowest first: the object takes the colour of the last threshold the value reaches.',
      onChange: (text) => {
        const list = [];
        for (const line of text.split('\n').map((l) => l.trim()).filter(Boolean)) {
          const m = /^(-?[\d.]+(?:e-?\d+)?)\s*[=:]\s*(.+)$/i.exec(line);
          if (!m || !Number.isFinite(Number(m[1]))) { ctx.store.log(`Thresholds: "${line}" is not "value = colour"`, 'warn'); return false; }
          list.push({ at: Number(m[1]), color: m[2].trim() });
        }
        if (!list.length) return false;
        list.sort((a, b) => a.at - b.at);
        editor.editElements('Set colour thresholds', (el) => { if (el.animation?.colors) el.animation.colors.steps = list; });
        return true;
      },
    });
  }

  ranged('bar', 'Fill level', 'Fill from', 'Fills the object like a level gauge between Min and Max of this value.', { min: 0, max: 100 });
  if (on('bar')) {
    num('animation.bar.min', 'Fill min', 'Fill level', 'Value at which the object is empty.', 0);
    num('animation.bar.max', 'Fill max', 'Fill level', 'Value at which the object is full.', 100);
    push({
      key: 'animation.bar.direction', label: 'Fill direction', cat: 'Fill level', type: 'enum', options: [{ value: '', label: 'up' }, 'down', 'left', 'right'],
      ...optional(nestedVal(els, 'animation.bar.direction')), desc: 'Which way the fill grows.',
      onChange: (v) => editor.editElements('Set fill direction', (el) => setNested(el, 'animation.bar.direction', v || undefined)),
    });
    push({ key: 'animation.bar.color', label: 'Fill colour', cat: 'Fill level', type: 'colour', ...nestedVal(els, 'animation.bar.color'), placeholder: '#3d8bfd', desc: 'Colour of the filled part.', onChange: (v) => editor.editElements('Set fill colour', (el) => setNested(el, 'animation.bar.color', v)) });
  }

  ranged('move', 'Move', 'Move by', 'Moves the object by the X / Y offset as this value goes from Min to Max.', { min: 0, max: 100, dx: 100, dy: 0 });
  if (on('move')) {
    num('animation.move.min', 'Move min', 'Move', 'Value at the object’s own place.', 0);
    num('animation.move.max', 'Move max', 'Move', 'Value at the full offset.', 100);
    num('animation.move.dx', 'X offset', 'Move', 'Horizontal offset at Max (screen units).', 0);
    num('animation.move.dy', 'Y offset', 'Move', 'Vertical offset at Max (screen units).', 0);
  }
  for (const [name, cat, label, desc, required, fromHint, toHint] of [
    ['rotate', 'Rotate', 'Rotate by', 'Rotates the object about its centre from From to To degrees as the value goes from Min to Max.', { min: 0, max: 100, from: 0, to: 360 }, 'Angle at Min (degrees).', 'Angle at Max (degrees).'],
    ['scale', 'Size', 'Size from', 'Scales the object about its centre from From to To (1 = own size) as the value goes from Min to Max.', { min: 0, max: 100, from: 0.5, to: 1 }, 'Size at Min (1 = own size).', 'Size at Max.'],
    ['opacity', 'Opacity', 'Opacity from', 'Opacity from From to To (0 to 1) as the value goes from Min to Max.', { min: 0, max: 100, from: 0.2, to: 1 }, 'Opacity at Min (0 to 1).', 'Opacity at Max.'],
  ]) {
    ranged(name, cat, label, desc, required);
    if (on(name)) {
      num(`animation.${name}.min`, `${cat} min`, cat, 'Value where From applies.', 0);
      num(`animation.${name}.max`, `${cat} max`, cat, 'Value where To applies.', 100);
      num(`animation.${name}.from`, `${cat} from`, cat, fromHint);
      num(`animation.${name}.to`, `${cat} to`, cat, toHint);
    }
  }

  const kinds = [...new Set(els.map((e) => e.kind))];
  if (kinds.every((k) => ['label', 'button', 'shape'].includes(k))) {
    ranged('text', 'Text', 'Text from', 'Shows this value as the object’s text, through the table below when it lists the value.', {});
    if (on('text')) {
      push({ key: 'animation.text.format', label: 'Text format', cat: 'Text', type: 'text', ...nestedVal(els, 'animation.text.format'), datalist: FORMATS, placeholder: 'automatic', desc: 'Number format for values not in the table.', onChange: (v) => editor.editElements('Set text format', (el) => setNested(el, 'animation.text.format', v.trim())) });
      const map = nestedVal(els, 'animation.text.map');
      push({
        key: 'animation.text.map', label: 'Texts', cat: 'Text', type: 'textarea', mixed: map.mixed,
        value: Object.entries(map.value ?? {}).map(([k, v]) => `${k} = ${v}`).join('\n'),
        desc: 'One "value = text" per line, e.g. 0 = Stopped, 1 = Running, true = Open.',
        onChange: (text) => {
          const m = {};
          for (const line of text.split('\n').map((l) => l.trim()).filter(Boolean)) {
            const i = line.indexOf('=');
            if (i <= 0) { ctx.store.log(`Texts: "${line}" is not "value = text"`, 'warn'); return false; }
            m[line.slice(0, i).trim()] = line.slice(i + 1).trim();
          }
          editor.editElements('Set texts', (el) => {
            if (!el.animation?.text) return;
            if (Object.keys(m).length) el.animation.text.map = m; else delete el.animation.text.map;
          });
          return true;
        },
      });
    }
  }
}

export { isIdentifier, setNested, nestedVal };

