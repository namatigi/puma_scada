// Automation document: events, recipes, reports and schedulers
// (automation.toml). One tab each: a grid of the items and, for the selected
// item, its commands, recipe fields or report tags.
//
// Events and schedules run on the server (the runtime), so their commands are
// write-tag, report and recipe apply / save-current; open-screen and show need
// an HMI and are not offered there.

import { h, iconButton, pickTag, tagInput } from './ui.js';
import { createGrid } from './grid.js';
import { clone, parseItem } from './model.js';
import { commandListEditor } from './screen-props.js';

export const EVENT_CONDITIONS = ['changes', 'becomes-true', 'becomes-false', 'rises-above', 'falls-below', 'equals'];
export const WEEKDAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
const SERVER_ACTIONS = ['write-tag', 'report', 'recipe'];
const needsLimit = (when) => ['rises-above', 'falls-below', 'equals'].includes(when);

/** `HH:MM`, 24-hour. */
export function validTime(at) {
  const m = /^(\d\d):(\d\d)$/.exec(String(at).trim());
  return Boolean(m) && Number(m[1]) < 24 && Number(m[2]) < 60;
}

/** "mon, tue" ⇄ ['mon','tue']; empty is every day. Answers null when a day is unknown. */
export function parseDays(text) {
  const days = String(text).toLowerCase().split(/[\s,;]+/).filter(Boolean).map((d) => d.slice(0, 3));
  if (days.some((d) => !WEEKDAYS.includes(d))) return null;
  return WEEKDAYS.filter((d) => days.includes(d));
}

/** A name not in `names`: base, base2, base3 … */
export function freeName(base, names) {
  const used = new Set(names);
  if (!used.has(base)) return base;
  let n = 2;
  while (used.has(`${base}${n}`)) n += 1;
  return `${base}${n}`;
}

const KINDS = {
  events: { key: 'event', label: 'Events', single: 'event', icon: 'events' },
  recipes: { key: 'recipe', label: 'Recipes', single: 'recipe', icon: 'recipes' },
  reports: { key: 'report', label: 'Reports', single: 'report', icon: 'report' },
  schedules: { key: 'schedule', label: 'Schedulers', single: 'schedule', icon: 'scheduler' },
};

export function createAutomationDoc(root, ctx, { tab = 'events' } = {}) {
  const { store } = ctx;
  let current = KINDS[tab] ? tab : 'events';
  let filter = '';
  const a = () => store.project.automation;
  const list = () => a()[KINDS[current].key];
  const edit = (label, fn) => store.edit('automation', label, (x) => { fn(x[KINDS[current].key], x); });
  const tagNames = () => store.project.tags.map((t) => t.name);

  const tabBtns = Object.entries(KINDS).map(([k, v]) => {
    const b = h('button', { type: 'button', class: 'st-subtab', text: v.label });
    b.addEventListener('click', () => showTab(k));
    return [k, b];
  });
  const search = h('input', { class: 'st-search', placeholder: 'Filter', spellcheck: 'false', style: { maxWidth: '240px' } });
  const count = h('span', { class: 'count' });
  const addBtn = iconButton('plus', 'Add', (e) => add(e.currentTarget), { label: 'Add' });
  const tools = h('div', { class: 'st-grid-tools' },
    h('div', { class: 'st-subtabs' }, tabBtns.map(([, b]) => b)),
    h('span', { class: 'st-tb-sep' }),
    addBtn,
    iconButton('duplicate', 'Duplicate the selected items', () => duplicate(), { label: 'Duplicate' }),
    iconButton('delete', 'Delete the selected items', () => removeSelected(), { label: 'Delete' }),
    h('span', { class: 'st-tb-sep' }), search, count);
  const gridHost = h('div', { class: 'st-grid-split' });
  const detail = h('div', { class: 'st-auto-detail' });
  const doc = h('div', { class: 'st-doc st-auto-doc' }, tools, h('div', { class: 'st-auto-body' }, gridHost, detail));
  root.appendChild(doc);

  let listId = null;
  function tagList() {
    if (!listId) {
      listId = `st-auto-tags-${Math.random().toString(36).slice(2, 7)}`;
      document.body.appendChild(h('datalist', { id: listId }));
    }
    document.getElementById(listId).replaceChildren(...tagNames().map((n) => h('option', { value: n })));
    return listId;
  }
  const tagColumn = (key = 'tag', label = 'Tag') => ({
    key, label, width: 190, get: (r) => r[key],
    custom: (input) => {
      input.setAttribute('list', tagList());
      input.addEventListener('dblclick', async () => {
        const t = await pickTag(input, store.project.tags, { current: input.value, allowNone: false });
        if (t) { input.value = t; input.dispatchEvent(new Event('change')); }
      });
    },
    validate: (v) => (tagNames().includes(v.trim()) ? null : 'Unknown tag (double-click to browse)'),
  });
  const nameColumn = { key: 'name', label: 'Name', width: 170, get: (r) => r.name, validate: (v, r) => (!v.trim() ? 'Required' : list().some((x, i) => i !== r._i && x.name === v.trim()) ? 'Name already used' : null) };
  const descColumn = { key: 'description', label: 'Description', width: 260, get: (r) => r.description ?? '' };
  const cmdCount = { key: 'commands', label: 'Commands', ro: true, width: 220, get: (r) => summary(r.command ?? []) };

  const COLUMNS = {
    events: [
      nameColumn,
      tagColumn(),
      { key: 'when', label: 'When', type: 'enum', options: EVENT_CONDITIONS, get: (r) => r.when },
      { key: 'limit', label: 'Limit', num: true, width: 80, get: (r) => r.limit ?? '', disabled: (r) => !needsLimit(r.when) },
      { key: 'enabled', label: 'Enabled', type: 'bool', get: (r) => r.enabled !== false },
      cmdCount,
      descColumn,
    ],
    recipes: [
      nameColumn,
      { key: 'fields', label: 'Fields', ro: true, width: 280, get: (r) => (r.field ?? []).map((f) => f.name).join(', ') },
      descColumn,
    ],
    reports: [
      nameColumn,
      { key: 'title', label: 'Title', width: 220, get: (r) => r.title ?? '' },
      { key: 'history_hours', label: 'Statistics (h)', num: true, width: 90, get: (r) => r.history_hours ?? '', validate: (v) => (v === '' || (Number.isInteger(Number(v)) && Number(v) > 0) ? null : 'Whole hours, or empty for none'), title: 'Minimum, average and maximum over this many hours (empty: current values only)' },
      { key: 'tags', label: 'Tags', ro: true, width: 260, get: (r) => `${(r.tags ?? []).length}: ${(r.tags ?? []).join(', ')}` },
      descColumn,
    ],
    schedules: [
      nameColumn,
      { key: 'at', label: 'At (HH:MM)', width: 80, get: (r) => r.at, validate: (v) => (validTime(v) ? null : 'HH:MM, 24-hour') },
      { key: 'days', label: 'Days', width: 170, get: (r) => (r.days?.length ? r.days.join(', ') : ''), placeholder: 'every day', validate: (v) => (parseDays(v) ? null : 'mon, tue, … (empty: every day)') },
      { key: 'enabled', label: 'Enabled', type: 'bool', get: (r) => r.enabled !== false },
      cmdCount,
      descColumn,
    ],
  };

  let probs = new Map();
  let grid = null;
  function makeGrid() {
    gridHost.replaceChildren();
    grid = createGrid(gridHost, {
      columns: COLUMNS[current],
      rows: () => list().map((x, i) => ({ ...x, _i: i })).filter((x) => !filter || JSON.stringify(x).toLowerCase().includes(filter)),
      onEdit,
      onSelect: () => { renderDetail(); ctx.onSelection?.(); },
      rowState: (r) => {
        const l = probs.get(`${KINDS[current].single}:${r.name}`);
        return l ? { cls: l.some((d) => d.severity === 'error') ? 'err' : 'warn', title: l.map((d) => `${d.code}: ${d.message}`).join('\n') } : {};
      },
    });
  }

  function onEdit(i, col, v) {
    const name0 = list()[i]?.name;
    edit(`Edit ${col.key} of ${name0}`, (items) => {
      const x = items[i];
      const opt = (k, val) => { if (val === '' || val === null || val === undefined) delete x[k]; else x[k] = val; };
      switch (col.key) {
        case 'name': x.name = String(v).trim(); break;
        case 'tag': x.tag = String(v).trim(); break;
        case 'when':
          x.when = v;
          if (needsLimit(v)) x.limit ??= 0; else delete x.limit;
          break;
        case 'limit': x.limit = v ?? 0; break;
        case 'enabled': if (v) delete x.enabled; else x.enabled = false; break;
        case 'description': opt('description', String(v).trim()); break;
        case 'title': opt('title', String(v).trim()); break;
        case 'history_hours': opt('history_hours', v === null ? undefined : Number(v)); break;
        case 'at': x.at = String(v).trim(); break;
        case 'days': { const d = parseDays(v) ?? []; if (d.length && d.length < 7) x.days = d; else delete x.days; break; }
        default: x[col.key] = v;
      }
    });
  }

  function selectedItem() {
    const sel = grid?.selection() ?? [];
    return sel.length === 1 ? { i: sel[0], item: list()[sel[0]] } : null;
  }

  function renderDetail() {
    const s = selectedItem();
    if (!s?.item) {
      detail.replaceChildren(h('div', { class: 'st-auto-hint', text: hint() }));
      return;
    }
    const { i, item } = s;
    const editItem = (label, fn) => edit(label, (items) => fn(items[i]));
    if (current === 'events' || current === 'schedules') {
      detail.replaceChildren(
        h('h3', { text: `${item.name}: commands` }),
        h('div', { class: 'st-auto-note', text: current === 'events' ? `Run on the runtime when ${item.tag} ${describeWhen(item)}.` : `Run on the runtime at ${item.at}${item.days?.length ? ` on ${item.days.join(', ')}` : ' every day'} (the runtime computer's local time).` }),
        commandListEditor(ctx, item.command ?? [], (label, next) => editItem(label, (x) => { x.command = next; }), { actions: SERVER_ACTIONS }));
    } else if (current === 'recipes') {
      detail.replaceChildren(h('h3', { text: `${item.name}: fields` }),
        h('div', { class: 'st-auto-note', text: 'Each field is a writable tag; value sets are saved and applied from the HMI (Recipes page).' }),
        fieldsEditor(item, editItem));
    } else {
      detail.replaceChildren(h('h3', { text: `${item.name}: tags` }),
        h('div', { class: 'st-auto-note', text: 'The report lists these tags with their current value and unit, and their statistics over the period.' }),
        reportTagsEditor(item, editItem));
    }
  }

  function fieldsEditor(r, editItem) {
    const wrap = h('div', { class: 'st-cmds' });
    (r.field ?? []).forEach((f, j) => {
      const name = h('input', { type: 'text', value: f.name, spellcheck: 'false' });
      name.addEventListener('change', () => { const v = name.value.trim(); if (v) editItem('Rename field', (x) => { x.field[j].name = v; }); });
      const unit = h('input', { type: 'text', value: f.unit ?? '', placeholder: 'unit', spellcheck: 'false' });
      unit.addEventListener('change', () => editItem('Field unit', (x) => { if (unit.value.trim()) x.field[j].unit = unit.value.trim(); else delete x.field[j].unit; }));
      const tag = tagInput({ value: f.tag, tags: () => store.project.tags, allowNone: false, filter: (t) => t.access && t.access !== 'read', onChange: (v) => editItem('Field tag', (x) => { x.field[j].tag = v; }) });
      const del = iconButton('delete', 'Remove field', () => editItem('Remove field', (x) => { x.field.splice(j, 1); }));
      wrap.appendChild(h('div', { class: 'st-cmd' }, h('label', { text: 'Name' }), name, h('label', { text: 'Tag' }), tag, h('label', { text: 'Unit' }), unit, h('div', { class: 'bar' }, del)));
    });
    const addField = h('button', { class: 'st-btn add', type: 'button', text: '+ Add field' });
    addField.addEventListener('click', async () => {
      const t = await pickTag(addField, store.project.tags, { allowNone: false, filter: (x) => x.access && x.access !== 'read' });
      if (!t) return;
      const def = store.project.tags.find((x) => x.name === t);
      editItem('Add field', (x) => {
        x.field ??= [];
        const f = { name: freeName(def?.description || t, x.field.map((y) => y.name)), tag: t };
        if (def?.unit) f.unit = def.unit;
        x.field.push(f);
      });
    });
    wrap.appendChild(addField);
    return wrap;
  }

  function reportTagsEditor(r, editItem) {
    const wrap = h('div', { class: 'st-cmds' });
    (r.tags ?? []).forEach((t, j) => {
      const input = tagInput({ value: t, tags: () => store.project.tags, allowNone: false, onChange: (v) => editItem('Set report tag', (x) => { x.tags[j] = v; }) });
      const up = iconButton('chevron-down', 'Move up', () => editItem('Move report tag', (x) => { if (j > 0) [x.tags[j - 1], x.tags[j]] = [x.tags[j], x.tags[j - 1]]; }));
      up.querySelector('svg').style.transform = 'rotate(180deg)';
      const del = iconButton('delete', 'Remove tag', () => editItem('Remove report tag', (x) => { x.tags.splice(j, 1); }));
      wrap.appendChild(h('div', { class: 'st-cmd', style: { gridTemplateColumns: '1fr auto auto' } }, input, up, del));
    });
    const addTag = h('button', { class: 'st-btn add', type: 'button', text: '+ Add tag' });
    addTag.addEventListener('click', async () => {
      const t = await pickTag(addTag, store.project.tags, { allowNone: false });
      if (t) editItem('Add report tag', (x) => { x.tags = [...(x.tags ?? []), t]; });
    });
    wrap.appendChild(addTag);
    return wrap;
  }

  async function add(anchor) {
    const names = list().map((x) => x.name);
    let item;
    if (current === 'events') {
      const tag = await pickTag(anchor, store.project.tags, { allowNone: false });
      if (!tag) return;
      const def = store.project.tags.find((t) => t.name === tag);
      item = def?.type === 'bool'
        ? { name: freeName(`${tag}_On`, names), tag, when: 'becomes-true', command: [] }
        : { name: freeName(`${tag}_Event`, names), tag, when: 'rises-above', limit: 100, command: [] };
    } else if (current === 'recipes') {
      item = { name: freeName('Recipe', names), field: [] };
    } else if (current === 'reports') {
      item = { name: freeName('Report', names), title: 'New report', tags: [], history_hours: 24 };
    } else {
      item = { name: freeName('Daily', names), at: '06:00', command: [] };
    }
    edit(`Add ${KINDS[current].single} ${item.name}`, (items) => { items.push(item); });
    grid.select([list().length - 1]);
    grid.focusCell(list().length - 1, 'name');
  }

  function duplicate() {
    const sel = grid.selection();
    if (!sel.length) return;
    edit(`Duplicate ${KINDS[current].label.toLowerCase()}`, (items) => {
      for (const i of sel) {
        const c = clone(items[i]);
        c.name = freeName(`${c.name}_copy`, items.map((x) => x.name));
        items.push(c);
      }
    });
  }

  function removeSelected() {
    const drop = new Set(grid.selection());
    if (!drop.size) return;
    store.edit('automation', `Delete ${drop.size} ${KINDS[current].label.toLowerCase()}`, (x) => {
      const k = KINDS[current].key;
      x[k] = x[k].filter((_, i) => !drop.has(i));
    });
    grid.select([]);
  }

  function hint() {
    const n = list().length;
    if (!n) return { events: 'No events yet. An event runs commands when a tag changes: “Add” and pick the tag.', recipes: 'No recipes yet. A recipe is a group of writable tags whose values are saved as named sets.', reports: 'No reports yet. A report prints current values and statistics of its tags.', schedules: 'No schedulers yet. A scheduler runs commands at a time of day.' }[current];
    return 'Select one row to edit its details.';
  }

  function showTab(k) {
    if (!KINDS[k]) return;
    current = k;
    for (const [key, b] of tabBtns) b.classList.toggle('on', key === k);
    addBtn.title = `Add a ${KINDS[k].single}`;
    makeGrid();
    refresh();
  }

  function refresh() {
    probs = new Map();
    for (const d of store.diagnostics) {
      if (d.file !== 'automation.toml') continue;
      const { type, name } = parseItem(d.item);
      const key = `${type}:${name}`;
      if (!probs.has(key)) probs.set(key, []);
      probs.get(key).push(d);
    }
    count.textContent = `${list().length} ${KINDS[current].label.toLowerCase()}`;
    grid.render();
    renderDetail();
  }

  search.addEventListener('input', () => { filter = search.value.trim().toLowerCase(); refresh(); });
  const offs = [
    store.on('changed', ({ part }) => { if (part === 'automation' || part === 'tags') refresh(); }),
    store.on('diagnostics', refresh),
  ];
  showTab(current);
  return {
    kind: 'automation',
    part: 'automation',
    el: doc,
    showTab,
    tab: () => current,
    focus: () => grid.el.focus({ preventScroll: true }),
    hasSelection: () => grid.selection().length > 0,
    deleteSelection: removeSelected,
    duplicate,
    reveal(type, name) {
      const k = Object.keys(KINDS).find((x) => KINDS[x].single === type);
      if (k && k !== current) showTab(k);
      const i = list().findIndex((x) => x.name === name);
      if (i >= 0) grid.select([i], { flash: true });
    },
    selectedItems: () => grid.selection().map((i) => list()[i]).filter(Boolean),
    selectedKind: () => KINDS[current].key,
    destroy() { offs.forEach((f) => f()); doc.remove(); },
  };
}

function describeWhen(e) {
  return { changes: 'changes', 'becomes-true': 'becomes true', 'becomes-false': 'becomes false', 'rises-above': `rises above ${e.limit}`, 'falls-below': `falls below ${e.limit}`, equals: `becomes ${e.limit}` }[e.when] ?? e.when;
}

function summary(cmds) {
  if (!cmds.length) return '(none)';
  return cmds.map((c) => (c.action === 'report' ? `report ${c.report}` : c.action === 'write-tag' ? `${c.tag} ← ${c.value}` : c.action === 'recipe' ? `${c.op ?? 'show'} ${c.recipe}${c.set ? `/${c.set}` : ''}` : c.action)).join('; ');
}
