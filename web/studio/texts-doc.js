// Texts document: texts.toml, one row per text id and one column per
// language. Screens and alarm messages use a text by writing "@Id".

import { h, iconButton } from './ui.js';
import { createGrid } from './grid.js';
import { parseItem } from './model.js';
import { languageName } from '../shared/texts.js';

const ID = /^[\p{L}\p{N}_.-]+$/u;

/** "en, sw fr" → ['en', 'sw', 'fr'] (lower case, no duplicates). */
export function parseLanguages(text) {
  const out = [];
  for (const c of String(text).toLowerCase().split(/[\s,;]+/).filter(Boolean)) if (!out.includes(c)) out.push(c);
  return out;
}

/** Every "@Id" a project uses: where, for the Texts document. */
export function textUses(project) {
  const out = new Map();
  const add = (id, where) => { if (!out.has(id)) out.set(id, []); out.get(id).push(where); };
  for (const s of project.screens ?? []) {
    for (const el of s.element ?? []) {
      for (const t of [el.text, el.on_text, el.off_text, ...(el.option ?? []).map((o) => o.text)]) {
        if (typeof t === 'string' && t[0] === '@') add(t.slice(1), `${s.name}/${el.id}`);
      }
    }
  }
  for (const a of project.alarms ?? []) if (typeof a.message === 'string' && a.message[0] === '@') add(a.message.slice(1), `alarm ${a.name}`);
  return out;
}

export function createTextsDoc(root, ctx) {
  const { store } = ctx;
  let filter = '';
  const t = () => store.project.texts;
  const langs = () => t().languages ?? [];
  const rows = () => Object.entries(t().text ?? {}).map(([id, v], i) => ({ id, ...v, _i: i, _id: id }));
  const edit = (label, fn) => store.edit('texts', label, (x) => { x.text ??= {}; fn(x); });

  const langInput = h('input', { class: 'st-search', style: { maxWidth: '200px' }, spellcheck: 'false', placeholder: 'en, sw, fr', title: 'Language codes, comma separated, in the order the HMI lists them' });
  const defSel = h('select', { title: 'Language shown until the operator picks another' });
  const search = h('input', { class: 'st-search', placeholder: 'Filter texts', spellcheck: 'false', style: { maxWidth: '240px' } });
  const count = h('span', { class: 'count' });
  const tools = h('div', { class: 'st-grid-tools' },
    iconButton('plus', 'Add a text', () => add(), { label: 'Add text' }),
    iconButton('plus', 'Add a text for every "@Id" used on screens and in alarms that has none', () => addMissing(), { label: 'Add used' }),
    iconButton('delete', 'Delete the selected texts', () => removeSelected(), { label: 'Delete' }),
    h('span', { class: 'st-tb-sep' }), h('span', { class: 'lbl', text: 'Languages' }), langInput,
    h('span', { class: 'lbl', text: 'Default' }), defSel,
    h('span', { class: 'st-tb-sep' }), search, count);
  const split = h('div', { class: 'st-grid-split' });
  const doc = h('div', { class: 'st-doc' }, tools, split);
  root.appendChild(doc);

  langInput.addEventListener('change', () => {
    const list = parseLanguages(langInput.value);
    store.edit('texts', 'Set languages', (x) => {
      if (list.length) x.languages = list; else delete x.languages;
      if (x.default && !list.includes(x.default)) delete x.default;
    });
  });
  defSel.addEventListener('change', () => store.edit('texts', 'Set default language', (x) => { if (defSel.value) x.default = defSel.value; else delete x.default; }));

  let grid = null;
  let uses = new Map();
  let probs = new Map();
  function columns() {
    return [
      { key: 'id', label: 'Id (use as @Id)', width: 180, get: (r) => r._id, validate: (v, r) => (!ID.test(v.trim()) ? 'Letters, digits, _ . -' : v.trim() !== r._id && t().text?.[v.trim()] ? 'Id already used' : null) },
      ...langs().map((l) => ({ key: `lang:${l}`, label: `${languageName(l)} (${l})`, width: 220, get: (r) => r[l] ?? '' })),
      { key: 'uses', label: 'Used by', ro: true, width: 260, get: (r) => (uses.get(r._id) ?? []).join(', '), title: 'Screens and alarms that show this text' },
    ];
  }
  function build() {
    split.replaceChildren();
    grid = createGrid(split, {
      columns: columns(),
      rows: () => rows().filter((r) => !filter || JSON.stringify(r).toLowerCase().includes(filter)),
      onEdit,
      onSelect: () => ctx.onSelection?.(),
      rowState: (r) => {
        const l = probs.get(r._id);
        if (l) return { cls: 'warn', title: l.join('\n') };
        return uses.has(r._id) ? {} : { cls: '', title: 'Not used on any screen or alarm yet' };
      },
    });
  }

  function onEdit(i, col, v) {
    const id = rows()[i]?._id;
    if (!id) return;
    if (col.key === 'id') {
      const next = String(v).trim();
      if (next === id) return;
      edit(`Rename text ${id}`, (x) => {
        const entries = Object.entries(x.text);
        x.text = Object.fromEntries(entries.map(([k, val]) => [k === id ? next : k, val]));
      });
      ctx.store.log(`Renamed text @${id} → @${next}; screens and alarms that use @${id} keep the old id`, 'warn');
      return;
    }
    const lang = col.key.slice(5);
    edit(`Edit ${lang} text of ${id}`, (x) => {
      const e = { ...(x.text[id] ?? {}) };
      if (String(v).trim()) e[lang] = String(v); else delete e[lang];
      x.text[id] = e;
    });
  }

  function freeId(base) {
    let id = base;
    for (let n = 2; t().text?.[id]; n += 1) id = `${base}${n}`;
    return id;
  }
  function add() {
    const id = freeId('Text');
    edit(`Add text ${id}`, (x) => { x.text[id] = {}; });
    const i = rows().findIndex((r) => r._id === id);
    grid.select([i]);
    grid.focusCell(i, langs()[0] ? `lang:${langs()[0]}` : 'id');
  }
  function addMissing() {
    const missing = [...textUses(store.project).keys()].filter((id) => !t().text?.[id]);
    if (!missing.length) { ctx.store.log('Every @Id used on screens and in alarms has a text', 'ok'); return; }
    edit(`Add ${missing.length} used text(s)`, (x) => { for (const id of missing) x.text[id] = {}; });
  }
  function removeSelected() {
    const drop = new Set(grid.selection().map((i) => rows()[i]?._id).filter(Boolean));
    if (!drop.size) return;
    edit(`Delete ${drop.size} text(s)`, (x) => { for (const id of drop) delete x.text[id]; });
    grid.select([]);
  }

  let lastLangs = '';
  function refresh() {
    uses = textUses(store.project);
    probs = new Map();
    for (const d of store.diagnostics) {
      if (d.file !== 'texts.toml') continue;
      const { name } = parseItem(d.item);
      if (!probs.has(name)) probs.set(name, []);
      probs.get(name).push(`${d.code}: ${d.message}`);
    }
    if (document.activeElement !== langInput) langInput.value = langs().join(', ');
    defSel.replaceChildren(h('option', { value: '', text: langs()[0] ? `(${langs()[0]})` : '(none)' }), ...langs().map((l) => h('option', { value: l, text: l })));
    defSel.value = t().default ?? '';
    const key = langs().join(',');
    if (!grid || key !== lastLangs) { lastLangs = key; build(); }
    count.textContent = `${rows().length} text(s) in ${langs().length} language(s)${langs().length ? '' : ' — enter the language codes first'}`;
    grid.render();
  }

  search.addEventListener('input', () => { filter = search.value.trim().toLowerCase(); refresh(); });
  const offs = [store.on('changed', ({ part }) => { if (part === 'texts' || part.startsWith('screen:') || part === 'alarms') refresh(); }), store.on('diagnostics', refresh)];
  refresh();
  return {
    kind: 'texts',
    part: 'texts',
    el: doc,
    focus: () => grid.el.focus({ preventScroll: true }),
    hasSelection: () => grid.selection().length > 0,
    deleteSelection: removeSelected,
    selectedTexts: () => grid.selection().map((i) => rows()[i]).filter(Boolean),
    reveal(id) {
      const i = rows().findIndex((r) => r._id === id);
      if (i >= 0) grid.select([i], { flash: true });
    },
    destroy() { offs.forEach((f) => f()); doc.remove(); },
  };
}
