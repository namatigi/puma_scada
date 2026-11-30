// Project settings and driver (editable), data (read-only) and Cross Reference documents.

import { h, iconButton, confirmDialog } from './ui.js';
import { createGrid } from './grid.js';
import { icon } from './icons.js';
import { whereUsed, usageCounts } from './model.js';

function field(label, input, hint) {
  return [h('label', { text: label }), input, hint ? h('div', { class: 'hint', text: hint }) : null];
}

export function createSettingsDoc(root, ctx) {
  const { store } = ctx;
  const body = h('div', { class: 'st-form-doc' });
  const doc = h('div', { class: 'st-doc' }, body);
  root.appendChild(doc);

  const edit = (label, fn) => store.edit('meta', label, fn);
  function input(value, onChange, attrs = {}) {
    const el = h('input', { type: attrs.type ?? 'text', spellcheck: 'false', ...attrs });
    el.value = value ?? '';
    el.addEventListener('change', () => onChange(attrs.type === 'number' ? Number(el.value) : el.value));
    return el;
  }

  function render() {
    const m = store.project.meta;
    const screens = store.project.screens.map((s) => s.name);
    const main = h('select', {}, h('option', { value: '', text: '(none)' }), ...screens.map((n) => h('option', { value: n, text: n })));
    main.value = m.main_screen ?? '';
    main.addEventListener('change', () => edit('Startup screen', (x) => { if (main.value) x.main_screen = main.value; else delete x.main_screen; }));
    const desc = h('textarea', { spellcheck: 'true' });
    desc.value = m.description ?? '';
    desc.addEventListener('change', () => edit('Description', (x) => { if (desc.value.trim()) x.description = desc.value; else delete x.description; }));
    const ms = (k, label, hint) => field(label, input(m.sampling?.[k], (v) => {
      if (!Number.isInteger(v) || v <= 0) { store.log(`${label} must be a positive whole number`, 'warn'); render(); return; }
      edit(label, (x) => { x.sampling = { ...x.sampling, [k]: v }; });
    }, { type: 'number', min: 1, step: 1 }), hint);
    const reports = h('textarea', { spellcheck: 'false' });
    reports.value = (m.reports ?? []).join('\n');
    reports.addEventListener('change', () => edit('Reports', (x) => {
      const list = reports.value.split(/\n+/).map((s) => s.trim()).filter(Boolean);
      if (list.length) x.reports = list; else delete x.reports;
    }));
    body.replaceChildren(...[
      h('h2', { text: 'Project Settings' }),
      h('div', { class: 'st-form' },
        ...field('Project name', input(m.name, (v) => { if (!v.trim()) { store.log('Project name must not be empty', 'warn'); render(); return; } edit('Project name', (x) => { x.name = v.trim(); }); })),
        ...field('Site / depot', input(m.site ?? '', (v) => edit('Site name', (x) => { if (v.trim()) x.site = v.trim(); else delete x.site; })), 'Where the project runs, e.g. the depot name. Shown first in the HMI top bar.'),
        ...field('Description', desc),
        ...field('Culture', input(m.culture, (v) => edit('Culture', (x) => { x.culture = v.trim() || 'en-us'; }), { list: 'st-cultures' }), 'Number and date format for displays, e.g. en-us, it-it, de-de.'),
        ...field('Startup screen', main)),
      h('h3', { text: 'Sampling' }),
      h('div', { class: 'st-form' },
        ...ms('fast_ms', 'Fast poll (ms)', 'Poll period for tags on the visible screen.'),
        ...ms('slow_ms', 'Slow poll (ms)', 'Poll period for tags nobody is looking at.'),
        ...ms('publish_ms', 'Publish (ms)', 'How often clients receive batched value changes.')),
      h('h3', { text: 'Reports' }),
      h('div', { class: 'st-form' }, ...field('Report names', reports, 'Extra report names commands may use, one per line. Report layouts are edited under Reports in the Project Explorer.')),
      h('h3', { text: 'OPC UA server' }),
      h('div', { class: 'st-form' }, ...opcuaFields(m)),
      m.origin ? h('h3', { text: 'Imported from' }) : null,
      m.origin ? h('table', { class: 'st-kv' }, h('tbody', {}, [['Tool', m.origin.tool], ['Version', m.origin.version], ['Project id', m.origin.project_id]].map(([k, v]) => h('tr', {}, h('td', { text: k }), h('td', { text: v }))))) : null,
    ].filter(Boolean));
    if (!document.getElementById('st-cultures')) {
      document.body.appendChild(h('datalist', { id: 'st-cultures' }, ['en-us', 'en-gb', 'it-it', 'de-de', 'fr-fr', 'es-es', 'pt-br', 'nl-nl'].map((c) => h('option', { value: c }))));
    }
  }

  /** [opcua]: the runtime's OPC UA server (IEC 62541). */
  function opcuaFields(m) {
    const o = m.opcua;
    const on = o ? o.enabled !== false : false;
    const set = (label, fn) => edit(label, (x) => {
      x.opcua ??= { listen: '0.0.0.0:4840' };
      fn(x.opcua);
      for (const k of ['anonymous', 'allow_unencrypted', 'trust_all_clients']) if (!x.opcua[k]) delete x.opcua[k];
      if (x.opcua.enabled !== false) delete x.opcua.enabled;
    });
    const check = (value, onChange) => {
      const el = h('input', { type: 'checkbox' });
      el.checked = Boolean(value);
      el.addEventListener('change', () => onChange(el.checked));
      return el;
    };
    const enabled = check(on, (v) => set(v ? 'Enable OPC UA server' : 'Disable OPC UA server', (x) => { x.enabled = v; }));
    if (!o) return field('Enabled', enabled, 'Clients (other SCADA, MES, historians, UaExpert) browse, read, subscribe to and write the tags. Users are the HMI’s: viewers read, operators also write.');
    const listen = input(o.listen ?? '0.0.0.0:4840', (v) => {
      if (!/^.+:\d{1,5}$/.test(v.trim())) { store.log('Listen must be address:port, e.g. 0.0.0.0:4840', 'warn'); render(); return; }
      set('OPC UA listen address', (x) => { x.listen = v.trim(); });
    });
    const host = input(o.host ?? '', (v) => set('OPC UA host name', (x) => { if (v.trim()) x.host = v.trim(); else delete x.host; }), { placeholder: '(this computer’s name)' });
    const url = `opc.tcp://${o.host || '<computer name>'}:${(o.listen ?? '').split(':').pop() || '4840'}/`;
    return [
      ...field('Enabled', enabled, `Endpoint ${url}. Signed and encrypted (Basic256Sha256, Aes128-Sha256-RsaOaep, Aes256-Sha256-RsaPss).`),
      ...field('Listen', listen, '0.0.0.0:4840 listens on every network card; 127.0.0.1:4840 only on this computer.'),
      ...field('Host name', host, 'The name clients use in endpoint URLs.'),
      ...field('Anonymous', check(o.anonymous, (v) => set('OPC UA anonymous', (x) => { x.anonymous = v; })), 'Clients may browse and read without signing in (never write).'),
      ...field('Unencrypted endpoint', check(o.allow_unencrypted, (v) => set('OPC UA unencrypted endpoint', (x) => { x.allow_unencrypted = v; })), 'Also offer security None (anonymous only; passwords are never accepted on it).'),
      ...field('Trust all clients', check(o.trust_all_clients, (v) => set('OPC UA trust all clients', (x) => { x.trust_all_clients = v; })), 'Otherwise move a client’s certificate from data/opcua/pki/rejected to pki/trusted to let it connect.'),
    ];
  }

  const off = store.on('changed', ({ part }) => { if (part === 'meta' && !doc.contains(document.activeElement)) render(); });
  const off2 = store.on('structure', render);
  render();
  return { kind: 'settings', part: 'meta', el: doc, focus: () => {}, destroy() { off(); off2(); doc.remove(); } };
}

function note(text) {
  return h('div', { class: 'st-readonly-note' }, icon('lock'), h('span', { text }));
}

function table(headers, rows) {
  return h('table', { class: 'st-table', style: { minWidth: '0', marginBottom: '8px' } },
    h('thead', {}, h('tr', {}, headers.map((t) => h('th', { text: t })))),
    h('tbody', {}, rows.map((r) => h('tr', {}, r.map((c) => h('td', { class: 'ro', text: c === undefined || c === null ? '' : String(c) }))))));
}

export const ADDRESSING = ['one-based', 'zero-based'];

const isInt = (v, min, max) => Number.isInteger(v) && v >= min && v <= max;

/** Same rule as `valid_host` in crates/model: an IP address or a host name, no scheme, port or spaces. */
export function validHost(host) {
  const v = String(host ?? '');
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(v)) return v.split('.').every((n) => Number(n) <= 255);
  if (v.includes(':')) return /^[0-9a-f:.]+$/i.test(v) && (v.match(/::/g) ?? []).length <= 1 && v.split(':').length >= 3;
  return v.length > 0 && v.length <= 253 && /^[A-Za-z0-9_.-]+$/.test(v) && !/^[.-]|[.-]$|\.\./.test(v);
}

/**
 * A driver (drivers/<name>.toml): connection settings and stations, edited as
 * the part "driver:<name>". Renaming a station moves the tags addressed to it;
 * the driver itself is not created, renamed or deleted here.
 */
export function createDriverDoc(root, ctx, name) {
  const { store } = ctx;
  const part = `driver:${name}`;
  const file = `drivers/${name}.toml`;
  const form = h('div', {});
  const stationsHost = h('div', { class: 'st-driver-stations' });
  const problemsHost = h('div', {});
  const count = h('span', { class: 'count' });
  const stationTools = h('div', { class: 'st-grid-tools' },
    iconButton('plus', 'Add a station (next free unit id)', () => addStation(), { label: 'Add station' }),
    iconButton('delete', 'Delete the selected stations', () => removeStations(), { label: 'Delete' }),
    h('span', { class: 'st-tb-sep' }), count);
  const body = h('div', { class: 'st-form-doc' }, form, h('h3', { text: 'Stations' }), stationTools, stationsHost, problemsHost);
  const doc = h('div', { class: 'st-doc' }, body);
  root.appendChild(doc);

  const driver = () => store.getPart(part);
  const stations = () => driver()?.station ?? [];
  const tagsOf = (station) => store.project.tags.filter((t) => t.address?.driver === name && (station === undefined || t.address.station === station));
  const edit = (label, fn) => store.edit(part, label, fn);

  function input(value, onChange, attrs = {}) {
    const el = h('input', { type: attrs.type ?? 'text', spellcheck: 'false', ...attrs });
    el.value = value ?? '';
    el.addEventListener('change', () => onChange(attrs.type === 'number' ? (el.value === '' ? NaN : Number(el.value)) : el.value));
    return el;
  }
  function check(value, onChange) {
    const el = h('input', { type: 'checkbox' });
    el.checked = Boolean(value);
    el.addEventListener('change', () => onChange(el.checked));
    return el;
  }
  const refuse = (msg) => { store.log(msg, 'warn'); renderForm(); };
  const whole = (key, label, min, max, hint) => field(label, input(driver()[key], (v) => {
    if (!isInt(v, min, max)) return refuse(`${label} must be a whole number from ${min} to ${max}`);
    edit(`${label} of ${name}`, (d) => { d[key] = v; });
  }, { type: 'number', min, max, step: 1 }), hint);

  function renderForm() {
    const d = driver();
    if (!d) { form.replaceChildren(h('div', { class: 'st-empty', text: `Driver ${name} no longer exists.` })); return; }
    const desc = h('textarea', { spellcheck: 'true' });
    desc.value = d.description ?? '';
    desc.addEventListener('change', () => edit(`Description of ${name}`, (x) => { if (desc.value.trim()) x.description = desc.value; else delete x.description; }));
    form.replaceChildren(
      h('h2', { text: `Driver: ${d.name}` }),
      h('div', { class: 'st-form' },
        ...field('Protocol', h('div', { class: 'ro', text: d.kind === 'modbus-tcp' ? 'Modbus TCP' : d.kind })),
        ...field('Description', desc),
        ...field('Host', input(d.host, (v) => {
          if (!validHost(v.trim())) return refuse(`"${v.trim()}" is not an IP address or host name (e.g. 192.168.1.20, without http:// or a port)`);
          edit(`Host of ${name}`, (x) => { x.host = v.trim(); });
        }), 'IP address or name of the device or gateway, e.g. 192.168.1.20.'),
        ...whole('port', 'Port', 1, 65535, 'Modbus TCP is usually 502.'),
        ...whole('poll_ms', 'Poll (ms)', 1, 3600000, 'How often the driver reads the registers its tags use.'),
        ...whole('timeout_ms', 'Timeout (ms)', 1, 3600000, 'How long to wait for an answer before a request counts as failed.'),
        ...field('Keep connection open', check(d.keep_open, (v) => edit(`${v ? 'Keep' : 'Close'} connection of ${name}`, (x) => { x.keep_open = v; })), 'Otherwise the driver connects for each poll cycle and disconnects after it.')),
      h('div', { class: 'st-driver-note', text: `Saved to ${file} with Ctrl+S; the running runtime restarts its drivers with the new settings.` }),
    );
  }

  const problems = () => store.diagnostics.filter((x) => x.file === file);
  const stationProblems = (sname) => problems().filter((x) => x.item === `station ${JSON.stringify(sname)}`);

  const grid = createGrid(stationsHost, {
    columns: [
      { key: 'name', label: 'Name', width: 180, get: (r) => r.name, validate: (v, r) => (!v.trim() ? 'A station needs a name' : stations().some((s, j) => j !== r._i && s.name === v.trim()) ? 'Another station has this name' : null) },
      { key: 'unit_id', label: 'Unit id', num: true, width: 70, get: (r) => r.unit_id, validate: (v) => (v !== '' && isInt(Number(v), 0, 255) ? null : '0…255'), title: 'Modbus unit (slave) address of the device' },
      { key: 'addressing', label: 'Addressing', type: 'enum', options: ADDRESSING, get: (r) => r.addressing ?? 'one-based', title: 'one-based: register 1 is protocol address 0; zero-based: register 0 is address 0' },
      { key: 'max_retries', label: 'Max retries', num: true, width: 80, get: (r) => r.max_retries ?? 3, validate: (v) => (v !== '' && isInt(Number(v), 0, 100) ? null : '0…100') },
      { key: 'tags', label: 'Tags', ro: true, num: true, get: (r) => tagsOf(r.name).length, title: 'Tags addressed to this station' },
    ],
    rows: () => stations().map((s, i) => ({ ...s, _i: i })),
    onEdit: (i, col, v) => editStation(i, col.key, v),
    onSelect: () => {},
    rowState: (r) => {
      const list = stationProblems(r.name);
      if (!list.length) return {};
      return { cls: list.some((x) => x.severity === 'error') ? 'err' : 'warn', title: list.map((x) => `${x.code}: ${x.message}`).join('\n') };
    },
  });

  function editStation(i, key, v) {
    const s0 = stations()[i];
    if (!s0) return;
    if (key === 'name') {
      const to = String(v).trim();
      if (!to || to === s0.name) return;
      if (stations().some((s, j) => j !== i && s.name === to)) { store.log(`Station "${to}" already exists`, 'warn'); grid.render(); return; }
      const moved = tagsOf(s0.name).length;
      edit(`Rename station ${s0.name}`, (d) => { d.station[i].name = to; });
      // Tags addressed to the station follow it (the Tags List keeps its own undo history).
      if (moved) {
        store.edit('tags', `Station ${s0.name} → ${to}`, (list) => { for (const t of list) if (t.address?.driver === name && t.address.station === s0.name) t.address.station = to; });
        store.log(`Renamed station ${s0.name} → ${to}; moved ${moved} tag(s) with it`);
      }
      return;
    }
    edit(`Edit ${key} of station ${s0.name}`, (d) => {
      const s = d.station[i];
      if (key === 'addressing') { if (v === 'one-based') delete s.addressing; else s.addressing = v; }
      else s[key] = v;
    });
  }

  function addStation() {
    if (!driver()) return;
    const used = new Set(stations().map((s) => s.unit_id));
    let unit = 1;
    while (used.has(unit) && unit < 247) unit += 1;
    const names = new Set(stations().map((s) => s.name));
    let n = stations().length + 1;
    while (names.has(`Station_${n}`)) n += 1;
    const template = stations().at(-1);
    const st = { name: `Station_${n}`, unit_id: unit, ...(template?.addressing ? { addressing: template.addressing } : {}), max_retries: template?.max_retries ?? 3 };
    edit(`Add station ${st.name}`, (d) => { d.station = [...(d.station ?? []), st]; });
    grid.focusCell(stations().length - 1, 'name');
  }

  async function removeStations() {
    const sel = grid.selection();
    if (!sel.length) { store.log('Select the stations to delete (click their row numbers)', 'warn'); return; }
    const names = sel.map((i) => stations()[i]?.name).filter(Boolean);
    const used = names.filter((n) => tagsOf(n).length);
    if (used.length) {
      const k = used.reduce((a, n) => a + tagsOf(n).length, 0);
      const ok = await confirmDialog({ title: 'Delete stations', text: `${used.join(', ')} ${used.length === 1 ? 'is' : 'are'} still used by ${k} tag(s). Delete anyway? Those tags show up in Problems until they are moved to another station. (Undo with Ctrl+Z.)`, okText: 'Delete', danger: true });
      if (!ok) return;
    }
    const drop = new Set(sel);
    edit(`Delete ${names.length} station(s)`, (d) => { d.station = (d.station ?? []).filter((_, i) => !drop.has(i)); });
    grid.select([]);
  }

  function renderRest() {
    count.textContent = `${stations().length} station(s) · ${tagsOf().length} tag(s) use this driver`;
    grid.render();
    const list = problems().filter((x) => x.severity !== 'note');
    problemsHost.replaceChildren(...(list.length ? [h('h3', { text: 'Problems' }), ...list.map((x) => h('div', { class: 'st-empty', text: `${x.code} ${x.item}: ${x.message}` }))] : []));
  }

  function render() {
    if (!form.contains(document.activeElement)) renderForm();
    renderRest();
  }

  const offs = [
    store.on('changed', ({ part: p }) => { if (p === part || p === 'tags') render(); }),
    store.on('diagnostics', renderRest),
    store.on('loaded', () => { renderForm(); renderRest(); }),
  ];
  renderForm();
  renderRest();
  return { kind: 'driver', part, el: doc, focus: () => {}, destroy() { offs.forEach((f) => f()); doc.remove(); } };
}

export function createDataDoc(root, ctx) {
  const { store } = ctx;
  const body = h('div', { class: 'st-form-doc' });
  const doc = h('div', { class: 'st-doc' }, body);
  root.appendChild(doc);
  function render() {
    const d = store.project.data ?? {};
    const tagsFor = (hname) => store.project.tags.filter((t) => t.historian === hname).length;
    body.replaceChildren(
      h('h2', { text: 'Historians, Data Loggers and Databases' }),
      note('Read-only here: edit data.toml and reload. Assign tags to historians in the Tags List.'),
      h('h3', { text: 'Historians' }),
      table(['Name', 'Enabled', 'Database', 'Keep (days)', 'Tags'], (d.historian ?? []).map((x) => [x.name, x.enabled === false ? 'no' : 'yes', x.database, Math.round(x.max_age_s / 86400), tagsFor(x.name)])),
      h('h3', { text: 'Data Loggers' }),
      table(['Name', 'Enabled', 'Database', 'Table', 'Record', 'Keep (days)', 'Columns'], (d.logger ?? []).map((x) => [x.name, x.enabled === false ? 'no' : 'yes', x.database, x.table, typeof x.record === 'string' ? x.record : `every ${x.record?.['every-s']} s`, Math.round(x.max_age_s / 86400), (x.column ?? []).map((c) => c.tag).join(', ')])),
      h('h3', { text: 'Databases' }),
      table(['Name', 'Provider', 'Server', 'Database', 'User', 'Password', 'Integrated auth'], (d.database ?? []).map((x) => [x.name, x.provider, x.server, x.database, x.user, x.password ? `${x.password} (secret reference)` : '', x.integrated_auth ? 'yes' : 'no'])),
    );
  }
  render();
  return { kind: 'data', part: null, el: doc, focus: () => {}, destroy() { doc.remove(); } };
}

export function createXrefDoc(root, ctx) {
  const { store } = ctx;
  let filter = '';
  const search = h('input', { class: 'st-search', placeholder: 'Filter tags or screens', spellcheck: 'false', style: { maxWidth: '360px' } });
  const tools = h('div', { class: 'st-grid-tools' }, search);
  const wrap = h('div', { class: 'st-grid-wrap' });
  const doc = h('div', { class: 'st-doc' }, tools, wrap);
  root.appendChild(doc);
  function render() {
    const counts = usageCounts(store.project);
    const rows = [];
    for (const t of store.project.tags) {
      const uses = whereUsed(store.project, t.name);
      const text = [t.name, t.description, ...uses.map((u) => `${u.screen ?? ''} ${u.id}`)].join(' ').toLowerCase();
      if (filter && !text.includes(filter)) continue;
      if (!uses.length) {
        rows.push(h('tr', {}, h('td', { class: 'ro', text: t.name }), h('td', { class: 'ro', text: t.type }), h('td', { class: 'ro', text: '—' }), h('td', { class: 'ro', text: t.historian ? `historian ${t.historian}` : 'unused' }), h('td', { class: 'ro', text: '' })));
        continue;
      }
      uses.forEach((u, k) => {
        const tr = h('tr', { style: { cursor: 'pointer' }, title: 'Open' },
          h('td', { class: 'ro', text: k ? '' : t.name }), h('td', { class: 'ro', text: k ? '' : t.type }),
          h('td', { class: 'ro', text: u.kind === 'element' ? u.screen : u.kind }), h('td', { class: 'ro', text: u.id }), h('td', { class: 'ro', text: u.role }));
        tr.addEventListener('click', () => ctx.reveal(u));
        rows.push(tr);
      });
    }
    const unused = store.project.tags.filter((t) => !(counts.get(t.name) > 0)).length;
    wrap.replaceChildren(h('table', { class: 'st-table' },
      h('thead', {}, h('tr', {}, ['Tag', 'Type', 'Screen / file', 'Object', 'Used as'].map((x) => h('th', { text: x })))),
      h('tbody', {}, rows)), h('div', { class: 'st-empty', text: `${store.project.tags.length} tags, ${unused} not referenced by screens, alarms or loggers.` }));
  }
  search.addEventListener('input', () => { filter = search.value.trim().toLowerCase(); render(); });
  const off = store.on('changed', render);
  render();
  return { kind: 'xref', part: null, el: doc, focus: () => search.focus(), setFilter(v) { search.value = v; filter = v.toLowerCase(); render(); }, destroy() { off(); doc.remove(); } };
}
