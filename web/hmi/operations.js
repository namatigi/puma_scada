// Recipes and reports page (#!recipes, #!reports): recipe value sets (edit,
// save, apply to the devices, capture the current values, delete) and reports
// (generate, open the generated files). Reading needs a viewer; everything
// that changes something needs an operator (docs/PROTOCOL.md).

import { h } from '../shared/svg.js';
import { toast } from '../shared/toast.js';
import { formatDateTime, formatValue } from '../shared/format.js';
import { canOperate, mayOperate, onAccessChange } from '../shared/access.js';

/**
 * @param {HTMLElement} host
 * @param {{api:object, tab?:'recipes'|'reports', recipe?:string, onTags?:() => void}} opts
 *   onTags: the recipe fields shown changed (subscribe to `tags()` for the Current column)
 */
export function createOperationsPage(host, opts) {
  const { api } = opts;
  const recipesPanel = h('div', { class: 'hmi-ops-panel' });
  const reportsPanel = h('div', { class: 'hmi-ops-panel', hidden: true });
  const auditPanel = h('div', { class: 'hmi-ops-panel', hidden: true });
  const tabs = [['recipes', 'Recipes', recipesPanel], ['reports', 'Reports', reportsPanel]];
  // The audit trail is for engineers and administrators (the server checks too).
  if (opts.canAudit?.() && api.audit) tabs.push(['audit', 'Audit trail', auditPanel]);
  const tabBtns = tabs.map(([key, label]) => h('button', { type: 'button', role: 'tab', class: 'hmi-tab', text: label, onclick: () => select(key) }));
  let current = null;
  /** Live tag values for the "current" column. */
  const live = new Map();
  const liveCells = new Map();

  function select(key) {
    current = key;
    tabs.forEach(([k, , panel], i) => {
      panel.hidden = k !== key;
      tabBtns[i].classList.toggle('hmi-on', k === key);
      tabBtns[i].setAttribute('aria-selected', String(k === key));
    });
    if (key === 'recipes') loadRecipes();
    else if (key === 'audit') loadAudit();
    else loadReports();
  }

  const locked = () => (canOperate() ? {} : { disabled: true, title: 'Sign in as an operator' });

  // ------------------------------------------------------------ recipes

  async function loadRecipes(keep = {}) {
    let res;
    try {
      res = await api.recipes();
    } catch (err) {
      recipesPanel.replaceChildren(h('p', { class: 'hmi-page-sub', text: `Recipes are not available: ${err.message}` }));
      return;
    }
    const recipes = res?.recipes ?? [];
    liveCells.clear();
    if (!recipes.length) {
      recipesPanel.replaceChildren(h('div', { class: 'mc-empty-state' }, h('span', { text: 'This project has no recipes' }), h('span', { class: 'hmi-page-sub', text: 'Recipes are defined in the studio (automation.toml).' })));
      return;
    }
    recipesPanel.replaceChildren(...recipes.map((r) => recipeCard(r, keep[r.name])));
    opts.onTags?.();
    if (opts.recipe) {
      recipesPanel.querySelector(`[data-recipe="${CSS.escape(opts.recipe)}"]`)?.scrollIntoView({ block: 'start' });
      opts.recipe = undefined;
    }
  }

  function recipeCard(r, keepSet) {
    const setNames = Object.keys(r.sets ?? {});
    let set = keepSet && r.sets[keepSet] ? keepSet : setNames[0] ?? null;
    const card = h('section', { class: 'hmi-ops-card', 'data-recipe': r.name });
    const picker = h('select', { class: 'hmi-ops-select', 'aria-label': `${r.name} value set` });
    const meta = h('span', { class: 'hmi-page-sub' });
    const body = h('tbody');
    const inputs = new Map();
    const newName = h('input', { class: 'hmi-ops-input', placeholder: 'New set name', 'aria-label': 'New set name', maxlength: 64 });

    function fillPicker() {
      picker.replaceChildren(...(setNames.length ? setNames.map((n) => h('option', { value: n, text: n })) : [h('option', { value: '', text: 'No value sets yet' })]));
      picker.value = set ?? '';
      picker.disabled = !setNames.length;
    }
    function fillRows() {
      const vs = set ? r.sets[set] : null;
      meta.textContent = vs ? `Saved ${formatDateTime(vs.saved_at)}${vs.saved_by ? ` by ${vs.saved_by}` : ''}` : '';
      inputs.clear();
      body.replaceChildren(...r.fields.map((f) => {
        const v = vs?.values?.[f.name];
        const input = h('input', { class: 'hmi-ops-input hmi-ops-value', value: v === undefined || v === null ? '' : String(v), 'aria-label': `${f.name} value`, disabled: !f.writable || !canOperate() });
        inputs.set(f.name, input);
        const cur = h('td', { class: 'mc-num hmi-ops-live', text: '' });
        liveCells.set(`${r.name}\u0000${f.name}`, { cell: cur, tag: f.tag, unit: f.unit });
        paintLive(cur, f.tag);
        return h('tr', { class: f.writable ? '' : 'hmi-ops-ro' },
          h('td', { text: f.name }),
          h('td', { class: 'hmi-ops-tag', text: f.tag }),
          h('td', {}, input),
          h('td', { text: f.unit ?? '' }),
          cur);
      }));
    }
    picker.onchange = () => { set = picker.value || null; fillRows(); };

    function valuesFromInputs() {
      const out = {};
      for (const f of r.fields) {
        const text = inputs.get(f.name)?.value.trim();
        if (!text) continue;
        if (f.type === 'bool') out[f.name] = /^(1|true|on|yes)$/i.test(text);
        else if (f.type === 'string') out[f.name] = text;
        else {
          const n = Number(text.replace(',', '.'));
          if (!Number.isFinite(n)) throw new Error(`${f.name}: "${text}" is not a number`);
          out[f.name] = n;
        }
      }
      return out;
    }
    async function act(what, fn, okText) {
      if (!mayOperate(what)) return;
      try {
        const res = await fn();
        if (okText) toast(okText(res), { kind: res?.ok === false ? 'warn' : 'ok', timeout: 3000 });
        return res;
      } catch (err) {
        toast(`${r.name}: ${err.message}`, { kind: 'error' });
        return undefined;
      }
    }
    const save = (name) => act('save recipe sets', async () => api.saveRecipeSet(r.name, name, valuesFromInputs()), () => `${r.name}: "${name}" saved`)
      .then((res) => res && loadRecipes({ [r.name]: name }));

    const buttons = h('div', { class: 'hmi-ops-actions' },
      h('button', { type: 'button', class: 'mc-btn mc-btn-primary', text: 'Apply to devices', ...locked(), onclick: () => {
        if (!set) return toast('Choose a value set first', { kind: 'warn' });
        act('apply recipes', () => api.applyRecipeSet(r.name, set), (res) => {
          const bad = (res?.results ?? []).filter((x) => !x.ok);
          return bad.length ? `${set}: ${bad.length} value(s) not written (${bad.map((b) => b.field).join(', ')})` : `${set} applied`;
        });
      } }),
      h('button', { type: 'button', class: 'mc-btn', text: 'Save', ...locked(), onclick: () => (set ? save(set) : toast('Enter a name and use "Save as"', { kind: 'warn' })) }),
      h('button', { type: 'button', class: 'mc-btn', text: 'Delete', ...locked(), onclick: () => {
        if (!set) return;
        if (!window.confirm(`Delete the value set "${set}" of ${r.name}?`)) return;
        act('delete recipe sets', () => api.deleteRecipeSet(r.name, set), () => `"${set}" deleted`).then((res) => res && loadRecipes());
      } }),
      h('span', { class: 'hmi-ops-gap' }),
      newName,
      h('button', { type: 'button', class: 'mc-btn', text: 'Save as', ...locked(), onclick: () => {
        const name = newName.value.trim();
        if (!name) return newName.focus();
        save(name);
      } }),
      h('button', { type: 'button', class: 'mc-btn', text: 'Capture current values', title: 'Store the devices’ current values as a set', ...locked(), onclick: () => {
        const name = newName.value.trim() || set;
        if (!name) return newName.focus();
        act('capture recipe sets', () => api.captureRecipeSet(r.name, name), () => `Current values saved as "${name}"`).then((res) => res && loadRecipes({ [r.name]: name }));
      } }));

    fillPicker();
    fillRows();
    card.append(
      h('div', { class: 'hmi-ops-head' }, h('h2', { text: r.name }), picker, meta),
      r.description ? h('p', { class: 'hmi-page-sub', text: r.description }) : null,
      h('div', { class: 'mc-table-scroll' }, h('table', { class: 'mc-table hmi-ops-table' },
        h('thead', {}, h('tr', {}, ['Field', 'Tag', 'Value', 'Unit', 'Current'].map((t) => h('th', { text: t })))), body)),
      buttons);
    return card;
  }

  function paintLive(cell, tag) {
    const v = live.get(tag);
    cell.textContent = v === undefined ? '—' : formatValue(v, { format: '#0.###' });
  }

  // ------------------------------------------------------------ reports

  async function loadReports() {
    let res;
    try {
      res = await api.reports();
    } catch (err) {
      reportsPanel.replaceChildren(h('p', { class: 'hmi-page-sub', text: `Reports are not available: ${err.message}` }));
      return;
    }
    const reports = res?.reports ?? [];
    const files = res?.files ?? [];
    const cards = reports.map((r) => h('div', { class: 'hmi-ops-card hmi-report-card' },
      h('div', { class: 'hmi-ops-head' }, h('h2', { text: r.title || r.name }), r.title ? h('span', { class: 'hmi-page-sub', text: r.name }) : null),
      h('div', { class: 'hmi-page-sub', text: r.tags ? `${r.tags.length} tags${r.history_hours ? ` · statistics over ${r.history_hours} h` : ''}` : 'Not set up in automation.toml' }),
      h('div', { class: 'hmi-ops-actions' },
        h('button', { type: 'button', class: 'mc-btn mc-btn-primary', text: 'Generate', ...locked(), disabled: !r.tags || !canOperate(), onclick: () => generateReport(api, r.name).then(loadReports) }))));
    const rows = files.map((f) => h('tr', {},
      h('td', { class: 'mc-num', text: formatDateTime(f.created) }),
      h('td', { text: f.report }),
      h('td', {}, h('a', { href: api.reportUrl ? api.reportUrl(f.url) : f.url, target: '_blank', rel: 'noopener', text: f.file }))));
    reportsPanel.replaceChildren(
      reports.length ? h('div', { class: 'hmi-ops-grid' }, cards) : h('div', { class: 'mc-empty-state' }, h('span', { text: 'This project has no reports' })),
      h('h2', { class: 'hmi-ops-sub', text: 'Generated reports' }),
      h('div', { class: 'hmi-ops-files' }, h('div', { class: 'mc-table-scroll' }, h('table', { class: 'mc-table' },
        h('thead', {}, h('tr', {}, ['Created', 'Report', 'File'].map((t) => h('th', { text: t })))),
        h('tbody', {}, rows.length ? rows : h('tr', { class: 'mc-empty' }, h('td', { colspan: 3, text: 'No reports generated yet' })))))));
  }

  // ------------------------------------------------------------ audit trail

  const auditUser = h('input', { class: 'hmi-ops-input', placeholder: 'User', 'aria-label': 'Filter by user', style: 'width:140px' });
  const auditAction = h('select', { class: 'hmi-ops-select', 'aria-label': 'Filter by action' },
    ...[['', 'All actions'], ['write', 'Writes'], ['alarm', 'Alarm actions'], ['recipe', 'Recipes'], ['report', 'Reports'], ['studio', 'Studio saves'], ['sign', 'Sign-in and out'], ['user', 'User management']].map(([v, t]) => h('option', { value: v, text: t })));
  const auditBody = h('tbody');
  auditPanel.append(
    h('div', { class: 'hmi-ops-actions' }, auditUser, auditAction, h('button', { type: 'button', class: 'mc-btn', text: '⟳ Refresh', onclick: () => loadAudit() })),
    h('div', { class: 'hmi-ops-files', style: 'max-height:none' }, h('div', { class: 'mc-table-scroll' }, h('table', { class: 'mc-table' },
      h('thead', {}, h('tr', {}, ['Time', 'User', 'Action', 'On', 'Details', 'From'].map((t) => h('th', { text: t })))), auditBody))));
  auditUser.addEventListener('change', () => loadAudit());
  auditAction.addEventListener('change', () => loadAudit());

  async function loadAudit() {
    try {
      const res = await api.audit({ user: auditUser.value.trim() || undefined, action: auditAction.value || undefined, limit: 500 });
      const rows = (res?.entries ?? []).map((e) => h('tr', { class: e.ok === false ? 'mc-row-bad' : '' },
        h('td', { class: 'mc-num', text: formatDateTime(e.ts) }),
        h('td', { text: e.user ?? '(runtime)' }),
        h('td', { text: e.action }),
        h('td', { text: e.target ?? '' }),
        h('td', { class: 'hmi-note', text: e.detail ?? '' }),
        h('td', { text: e.source ?? '' })));
      auditBody.replaceChildren(...(rows.length ? rows : [h('tr', { class: 'mc-empty' }, h('td', { colspan: 6, text: 'Nothing recorded yet' }))]));
    } catch (err) {
      auditBody.replaceChildren(h('tr', { class: 'mc-empty' }, h('td', { colspan: 6, text: `Audit trail not available: ${err.message}` })));
    }
  }

  const page = h('div', { class: 'hmi-page hmi-ops-page' },
    h('div', { class: 'hmi-page-head' }, h('h1', { text: 'Recipes & reports' }), h('div', { class: 'hmi-tabs', role: 'tablist' }, tabBtns)),
    recipesPanel, reportsPanel, auditPanel);
  host.replaceChildren(page);
  const offAccess = onAccessChange?.(() => select(current));
  select(opts.tab ?? 'recipes');

  return {
    /** Live values, to show next to the recipe fields. */
    update(changes) {
      const entries = changes instanceof Map ? [...changes] : Object.entries(changes ?? {});
      for (const [tag, sample] of entries) live.set(tag, sample && typeof sample === 'object' && 'v' in sample ? sample.v : sample);
      for (const { cell, tag } of liveCells.values()) paintLive(cell, tag);
    },
    tags: () => [...new Set([...liveCells.values()].map((x) => x.tag))],
    destroy() {
      offAccess?.();
      host.replaceChildren();
    },
  };
}

/** Generates a report and opens it in a new tab. Returns the file, or undefined. */
export async function generateReport(api, name, tags = []) {
  if (!mayOperate('generate reports')) return undefined;
  // Opened now, while the click still counts, so the browser does not block it.
  const win = window.open('about:blank', '_blank');
  try {
    const res = await api.generateReport(name, tags);
    const url = api.reportUrl ? api.reportUrl(res.report.url) : res.report.url;
    if (win) win.location.href = url;
    else toast(`Report "${name}" is ready`, { kind: 'ok' });
    return res.report;
  } catch (err) {
    win?.close();
    toast(`Report "${name}": ${err.message}`, { kind: 'error' });
    return undefined;
  }
}
