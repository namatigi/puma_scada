// Screen document: the shared renderer in design mode under an SVG overlay that
// draws the grid, selection, handles, marquee and smart guides. Every edit goes
// through store.edit(), so it is undoable and marks the screen dirty.
//
// Beyond selecting and moving: draw pipelines point by point (P), drag, add
// and remove their bends, edit label and button text in place (double-click),
// bind tags from the context menu, pan (Space+drag or the middle button),
// hover cards with live values, and Test mode (F9), where the screen runs
// against the live runtime and clicks operate it.

import { translator, defaultLanguage } from '../shared/texts.js';
import { createScreenView } from '../shared/renderer.js';
import { s } from '../shared/svg.js';
import { formatValue, formatAge, parseInputValue } from '../shared/format.js';
import { toast } from '../shared/toast.js';
import { h, iconButton, showMenu, pickTag } from './ui.js';
import { icon } from './icons.js';
import {
  snap, tidy, bounds, unionBounds, rectFrom, contains, intersects, corners, HANDLES, handleOffset,
  rotatePoint, resizeRect, angleFrom, align, distribute, sameSize, centreOnScreen, scalePoints,
  pipeFromPoints, absolutePoints, constrain45, nearestSegment,
} from './geometry.js';
import { newElement, nextId, prefixFor, clone, KIND_INFO, elementRefs } from './model.js';

/** Kinds that take a tag (or, for trends and charts, more tags) by drag-and-drop or the context menu. */
const TAG_KINDS = ['display', 'pipeline', 'symbol', 'trend', 'gauge', 'bar-graph', 'chart', 'slider', 'switch', 'combo-box'];

export const ZOOM_STEPS = [0.1, 0.125, 0.25, 0.33, 0.5, 0.67, 0.75, 1, 1.25, 1.5, 2, 3, 4, 6, 8];
export const DRAG_ELEMENT = 'application/x-moviclone-element';
export const DRAG_TAG = 'application/x-moviclone-tag';

/** Clipboard shared by every screen document (copy on one screen, paste on another). */
const clipboard = { elements: [], pasteCount: 0 };
const GRID_MINOR = 'rgba(255,255,255,0.09)';
const GRID_MAJOR = 'rgba(255,255,255,0.18)';

export function createScreenEditor(root, ctx) {
  const { store, prefs, symbolMap } = ctx;
  let name = ctx.name;
  const part = () => `screen:${name}`;
  const screen = () => store.getPart(part());

  let zoom = 1;
  let selection = [];
  let view = null;
  let values = new Map();
  let preview = null; // {id: {x,y,w,h,rotation}} while dragging
  let hoverId = null;
  let drawer = null; // 'objects' | 'tags' | null
  let tool = 'select'; // 'select' | 'pipe'
  let draft = null; // pipeline being drawn: { points: [[x, y]…], cursor: [x, y] }
  let testing = false; // Test mode: the screen runs and clicks operate the runtime
  let spaceDown = false;
  let hoverTimer = null;

  // ---------------------------------------------------------------- DOM
  const host = h('div', { class: 'st-canvas-host' });
  const layer = s('svg', { class: 'st-sel-layer' });
  const frame = h('div', { class: 'st-canvas-frame' }, host, layer);
  const pad = h('div', { class: 'st-canvas-pad' }, frame);
  const scroller = h('div', { class: 'st-canvas-scroll', tabindex: '0', 'aria-label': 'Screen canvas' }, pad);
  const sizeTip = h('div', { class: 'st-size-tip', hidden: true });
  scroller.appendChild(sizeTip);
  const card = h('div', { class: 'st-hover-card', hidden: true, role: 'tooltip' });
  scroller.appendChild(card);
  const testBar = h('div', { class: 'st-test-bar', hidden: true, role: 'status' },
    icon('test'),
    h('span', { class: 'grow', text: 'Testing: the screen runs with live values, and clicks, entries and buttons operate the running project. Editing is off.' }),
    h('button', { class: 'st-btn', type: 'button', text: 'Stop Testing (Esc)', onclick: () => setTesting(false) }));
  const drawerEl = h('div', { class: 'st-drawer', hidden: true });

  const num = (label, key, title) => {
    const input = h('input', { class: 'num', type: 'number', step: 'any', title, 'aria-label': title });
    input.addEventListener('change', () => applyBox(key, Number(input.value)));
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { input.blur(); scroller.focus(); } });
    return { el: h('label', {}, h('span', { text: label }), input), input };
  };
  const fx = num('X', 'x', 'Left (screen units)');
  const fy = num('Y', 'y', 'Top (screen units)');
  const fw = num('W', 'w', 'Width');
  const fh = num('H', 'h', 'Height');
  const fr = num('R', 'rotation', 'Rotation in degrees, clockwise');
  const zoomSel = h('select', { title: 'Zoom', 'aria-label': 'Zoom' },
    h('option', { value: 'fit', text: 'Fit' }), ...ZOOM_STEPS.map((z) => h('option', { value: String(z), text: `${Math.round(z * 100)}%` })));
  zoomSel.addEventListener('change', () => (zoomSel.value === 'fit' ? zoomFit() : setZoom(Number(zoomSel.value))));
  const langSel = h('select', { title: 'Preview "@Id" texts in this language (Texts in the Project Explorer)' });
  let previewLang = '';
  const fillLangs = () => {
    const langs = store.project.texts?.languages ?? [];
    langSel.replaceChildren(h('option', { value: '', text: 'Default' }), ...langs.map((l) => h('option', { value: l, text: l })));
    langSel.value = langs.includes(previewLang) ? previewLang : '';
    langSel.disabled = !langs.length;
  };
  fillLangs();
  langSel.addEventListener('change', () => { previewLang = langSel.value; render(); });
  const tabObjects = h('button', { class: 'st-subtab', type: 'button', text: 'Objects' });
  const tabTags = h('button', { class: 'st-subtab', type: 'button', text: 'Tags Explorer' });
  tabObjects.addEventListener('click', () => toggleDrawer('objects'));
  tabTags.addEventListener('click', () => toggleDrawer('tags'));
  const penBtn = iconButton('pen', 'Draw a pipeline (P): click to add bends, double-click or Enter to finish', () => setTool(tool === 'pipe' ? 'select' : 'pipe'), { label: 'Pipe' });
  const testBtn = iconButton('test', 'Test the screen (F9): run it against the live runtime and operate it', () => setTesting(!testing), { label: 'Test' });
  const bar = h('div', { class: 'st-canvas-bar' },
    h('label', { class: 'lang' }, h('span', { text: 'Language' }), langSel),
    h('label', {}, h('span', { text: 'Zoom' }), zoomSel),
    iconButton('minus', 'Zoom out', () => stepZoom(-1)), iconButton('plus', 'Zoom in', () => stepZoom(1)),
    h('span', { class: 'st-tb-sep' }), penBtn, testBtn,
    h('span', { class: 'st-tb-sep' }), fx.el, fy.el, fw.el, fh.el, fr.el,
    h('span', { class: 'spacer' }), h('div', { class: 'st-subtabs' }, tabObjects, tabTags));
  fr.el.classList.add('rot');
  const doc = h('div', { class: 'st-doc st-screen-doc' }, testBar, scroller, drawerEl, h('div', { class: 'st-canvas-wrap' }, bar));
  root.appendChild(doc);

  // ---------------------------------------------------------------- rendering
  function render() {
    const scr = screen();
    if (!scr) return;
    const shown = preview ? withPreview(scr) : scr;
    view?.destroy();
    host.replaceChildren();
    const texts = store.project.texts;
    const translate = translator(texts, previewLang || defaultLanguage(texts));
    view = createScreenView(host, shown, testing
      ? { project: store.project, symbolMap, mode: 'runtime', widgets: 'live', api: ctx.httpApi, values, onCommand: testCommand, translate }
      : { project: store.project, symbolMap, mode: 'design', widgets: 'placeholder', values, translate });
    sizeFrame();
    drawOverlay();
  }

  function withPreview(scr) {
    return { ...scr, element: scr.element.map((el) => (preview[el.id] ? { ...el, ...preview[el.id] } : el)) };
  }

  function sizeFrame() {
    const scr = screen();
    if (!scr) return;
    frame.style.width = `${scr.width * zoom}px`;
    frame.style.height = `${scr.height * zoom}px`;
    layer.setAttribute('viewBox', `0 0 ${scr.width} ${scr.height}`);
    view?.resize?.();
  }

  const elementById = (id) => {
    const el = screen()?.element.find((e) => e.id === id);
    return el && preview?.[id] ? { ...el, ...preview[id] } : el;
  };
  const selected = () => selection.map(elementById).filter(Boolean);

  function drawOverlay() {
    const scr = screen();
    if (!scr) return;
    layer.replaceChildren();
    if (testing) { renderBarValues(); return; }
    const px = 1 / zoom; // one screen pixel in screen units
    if (prefs.grid && prefs.gridSize * zoom >= 4) {
      const gs = prefs.gridSize;
      const id = `grid-${Math.random().toString(36).slice(2, 8)}`;
      const major = gs * 5;
      layer.appendChild(s('defs', {},
        s('pattern', { id, width: major, height: major, patternUnits: 'userSpaceOnUse' },
          ...Array.from({ length: 5 }, (_, i) => [
            s('line', { x1: i * gs, y1: 0, x2: i * gs, y2: major, stroke: i ? GRID_MINOR : GRID_MAJOR, 'stroke-width': px }),
            s('line', { x1: 0, y1: i * gs, x2: major, y2: i * gs, stroke: i ? GRID_MINOR : GRID_MAJOR, 'stroke-width': px }),
          ]).flat())));
      layer.appendChild(s('rect', { class: 'st-grid', x: 0, y: 0, width: scr.width, height: scr.height, fill: `url(#${id})` }));
    }
    if (hoverId && !selection.includes(hoverId)) {
      const el = elementById(hoverId);
      if (el) layer.appendChild(polygon(el, 'st-hover-box'));
    }
    const els = selected();
    els.forEach((el, i) => layer.appendChild(polygon(el, `st-sel-box${i === 0 ? ' primary' : ''}`)));
    if (els.length > 1) {
      const u = unionBounds(els);
      layer.appendChild(s('rect', { class: 'st-group-box', x: u.x - 3 * px, y: u.y - 3 * px, width: u.w + 6 * px, height: u.h + 6 * px }));
    }
    if (els.length === 1) drawHandles(els[0], px);
    if (els.length === 1 && els[0].kind === 'pipeline' && !els[0].rotation && tool === 'select') drawBends(els[0], px);
    if (tool === 'pipe') drawDraft(px);
    renderBarValues();
  }

  /** A selected pipeline's bends (drag to move, double-click to remove) and "+" between them (drag to add one). */
  function drawBends(el, px) {
    const pts = absolutePoints(el);
    pts.forEach(([x, y], i) => {
      if (i < pts.length - 1) {
        const [nx, ny] = pts[i + 1];
        if (Math.hypot(nx - x, ny - y) * zoom > 28) {
          const add = s('circle', { class: 'st-bend-add', cx: (x + nx) / 2, cy: (y + ny) / 2, r: 4 * px, 'data-insert': i });
          add.appendChild(s('title', {}, 'Drag to add a bend'));
          layer.appendChild(add);
        }
      }
      const c = s('circle', { class: 'st-bend', cx: x, cy: y, r: 5.5 * px, 'data-vertex': i });
      c.appendChild(s('title', {}, 'Drag to move this bend; double-click to remove it'));
      layer.appendChild(c);
    });
  }

  /** The pipeline being drawn, with a rubber band to the pointer. */
  function drawDraft(px) {
    if (!draft) return;
    const pts = [...draft.points, draft.cursor].filter(Boolean);
    const t = 26;
    layer.appendChild(s('polyline', { class: 'st-draft', points: pts.map((p) => p.join(',')).join(' '), 'stroke-width': t }));
    layer.appendChild(s('polyline', { class: 'st-draft-line', points: pts.map((p) => p.join(',')).join(' '), 'stroke-width': 1.5 * px }));
    for (const [x, y] of draft.points) layer.appendChild(s('circle', { class: 'st-bend', cx: x, cy: y, r: 4.5 * px }));
  }

  function polygon(el, cls) {
    return s('polygon', { class: cls, points: corners(el).map((p) => p.join(',')).join(' ') });
  }

  function drawHandles(el, px) {
    const size = 7 * px;
    const cx = el.x + el.w / 2;
    const cy = el.y + el.h / 2;
    for (const hd of HANDLES) {
      const [ox, oy] = handleOffset(hd, el.w, el.h);
      const [x, y] = rotatePoint(el.x + ox, el.y + oy, cx, cy, el.rotation || 0);
      const r = s('rect', { class: 'st-handle primary', x: x - size / 2, y: y - size / 2, width: size, height: size, 'data-handle': hd });
      r.style.cursor = cursorFor(hd, el.rotation || 0);
      layer.appendChild(r);
    }
    const [tx, ty] = rotatePoint(cx, el.y, cx, cy, el.rotation || 0);
    const [rx, ry] = rotatePoint(cx, el.y - 22 * px, cx, cy, el.rotation || 0);
    layer.appendChild(s('line', { class: 'st-rot-line', x1: tx, y1: ty, x2: rx, y2: ry }));
    layer.appendChild(s('circle', { class: 'st-rot-handle', cx: rx, cy: ry, r: 4.5 * px, 'data-rotate': '1' }));
  }

  function cursorFor(handle, rot) {
    const dirs = ['n', 'ne', 'e', 'se', 's', 'sw', 'w', 'nw'];
    const base = dirs.indexOf(handle);
    const k = (base + Math.round((((rot % 360) + 360) % 360) / 45)) % 8;
    return ['ns-resize', 'nesw-resize', 'ew-resize', 'nwse-resize', 'ns-resize', 'nesw-resize', 'ew-resize', 'nwse-resize'][k];
  }

  function renderBarValues() {
    const els = selected();
    const fields = [fx, fy, fw, fh, fr];
    if (!els.length) {
      const scr = screen();
      fields.forEach((f) => { f.input.value = ''; f.input.disabled = true; });
      fw.input.value = scr?.width ?? '';
      fh.input.value = scr?.height ?? '';
      return;
    }
    fields.forEach((f) => { f.input.disabled = false; });
    const one = (k) => {
      const vs = new Set(els.map((e) => tidy(e[k] ?? 0)));
      return vs.size === 1 ? String([...vs][0]) : '';
    };
    if (document.activeElement !== fx.input) fx.input.value = one('x');
    if (document.activeElement !== fy.input) fy.input.value = one('y');
    if (document.activeElement !== fw.input) fw.input.value = one('w');
    if (document.activeElement !== fh.input) fh.input.value = one('h');
    if (document.activeElement !== fr.input) fr.input.value = one('rotation');
  }

  function applyBox(key, v) {
    if (!Number.isFinite(v)) { renderBarValues(); return; }
    if (!selection.length) {
      if (key === 'w' || key === 'h') {
        if (v <= 0) { renderBarValues(); return; }
        store.edit(part(), key === 'w' ? 'Screen width' : 'Screen height', (scr) => { scr[key === 'w' ? 'width' : 'height'] = v; });
      }
      return;
    }
    if ((key === 'w' || key === 'h') && v < 1) { renderBarValues(); return; }
    editElements(`Set ${key.toUpperCase()}`, (el) => {
      if (key === 'rotation') el.rotation = ((v % 360) + 360) % 360;
      else if (key === 'w' || key === 'h') resizeElementTo(el, key === 'w' ? v : el.w, key === 'h' ? v : el.h);
      else el[key] = v;
    });
  }

  function resizeElementTo(el, w, h) {
    if ((el.kind === 'pipeline' || el.kind === 'shape') && Array.isArray(el.points)) el.points = scalePoints(el.points, el.w, el.h, w, h);
    el.w = tidy(w);
    el.h = tidy(h);
  }

  // ---------------------------------------------------------------- selection
  function setSelection(ids, { scroll = false } = {}) {
    const scr = screen();
    const valid = new Set(scr?.element.map((e) => e.id));
    const next = [...new Set(ids)].filter((id) => valid.has(id));
    const changed = next.join('\n') !== selection.join('\n');
    selection = next;
    drawOverlay();
    if (scroll && next.length) scrollIntoView(next[0]);
    if (changed) notifySelection();
    if (drawer) renderDrawer();
  }

  function notifySelection() {
    ctx.onSelection?.({ editor: api, ids: [...selection] });
  }

  function scrollIntoView(id) {
    const el = elementById(id);
    if (!el) return;
    const b = bounds(el);
    const fr0 = frame.offsetLeft;
    const ft0 = frame.offsetTop;
    const cx = fr0 + (b.x + b.w / 2) * zoom;
    const cy = ft0 + (b.y + b.h / 2) * zoom;
    scroller.scrollTo({ left: cx - scroller.clientWidth / 2, top: cy - scroller.clientHeight / 2, behavior: 'smooth' });
  }

  // ---------------------------------------------------------------- edits
  /** Applies fn to each selected element as one undo step. */
  function editElements(label, fn, opts = {}) {
    const ids = new Set(selection);
    return store.edit(part(), label, (scr) => {
      for (const el of scr.element) if (ids.has(el.id)) fn(el);
    }, opts);
  }

  function applyPatches(label, patches) {
    if (!patches.length) return;
    const byId = new Map(patches.map((p) => [p.id, p]));
    store.edit(part(), label, (scr) => {
      for (const el of scr.element) {
        const p = byId.get(el.id);
        if (!p) continue;
        if (p.w !== undefined || p.h !== undefined) resizeElementTo(el, p.w ?? el.w, p.h ?? el.h);
        el.x = tidy(p.x ?? el.x);
        el.y = tidy(p.y ?? el.y);
      }
    });
  }

  function nudge(dx, dy) {
    if (!selection.length) return;
    editElements('Nudge', (el) => { el.x = tidy(el.x + dx); el.y = tidy(el.y + dy); }, { coalesce: 'nudge' });
  }

  function deleteSelection() {
    if (!selection.length) return;
    const ids = new Set(selection);
    const n = ids.size;
    store.edit(part(), n === 1 ? `Delete ${selection[0]}` : `Delete ${n} objects`, (scr) => {
      scr.element = scr.element.filter((el) => !ids.has(el.id));
    });
    setSelection([]);
  }

  function copySelection() {
    const els = selected();
    if (!els.length) return false;
    clipboard.elements = clone(els);
    clipboard.pasteCount = 0;
    try {
      navigator.clipboard?.writeText(JSON.stringify({ moviclone: 'elements', elements: els }, null, 2)).catch(() => {});
    } catch { /* clipboard API unavailable */ }
    return true;
  }

  function insertElements(els, label, { offset = 0, at = null } = {}) {
    if (!els.length) return [];
    const ids = [];
    store.edit(part(), label, (scr) => {
      const taken = new Set();
      const u = unionBounds(els);
      for (const src of els) {
        const el = clone(src);
        el.id = nextId(scr, prefixFor(el), taken);
        taken.add(el.id);
        if (at) {
          el.x = tidy(src.x - u.x + at.x);
          el.y = tidy(src.y - u.y + at.y);
        } else {
          el.x = tidy(src.x + offset);
          el.y = tidy(src.y + offset);
        }
        scr.element.push(el);
        ids.push(el.id);
      }
    });
    setSelection(ids);
    return ids;
  }

  function paste() {
    if (!clipboard.elements.length) return;
    clipboard.pasteCount += 1;
    const step = Math.max(prefs.gridSize, 10);
    insertElements(clipboard.elements, clipboard.elements.length === 1 ? 'Paste' : `Paste ${clipboard.elements.length} objects`, { offset: step * clipboard.pasteCount });
  }

  function duplicate() {
    const els = selected();
    if (!els.length) return;
    insertElements(els, 'Duplicate', { offset: Math.max(prefs.gridSize, 10) });
  }

  function zorder(how) {
    if (!selection.length) return;
    const ids = new Set(selection);
    store.edit(part(), { front: 'Bring to front', back: 'Send to back', forward: 'Bring forward', backward: 'Send backward' }[how], (scr) => {
      const list = scr.element;
      if (how === 'front') scr.element = [...list.filter((e) => !ids.has(e.id)), ...list.filter((e) => ids.has(e.id))];
      else if (how === 'back') scr.element = [...list.filter((e) => ids.has(e.id)), ...list.filter((e) => !ids.has(e.id))];
      else if (how === 'forward') {
        for (let i = list.length - 2; i >= 0; i -= 1) {
          if (ids.has(list[i].id) && !ids.has(list[i + 1].id)) [list[i], list[i + 1]] = [list[i + 1], list[i]];
        }
      } else {
        for (let i = 1; i < list.length; i += 1) {
          if (ids.has(list[i].id) && !ids.has(list[i - 1].id)) [list[i], list[i - 1]] = [list[i - 1], list[i]];
        }
      }
    });
  }

  // ---------------------------------------------------------------- zoom
  function setZoom(z, anchor = null) {
    const nz = Math.max(0.05, Math.min(8, z));
    const prev = zoom;
    let keep = null;
    if (anchor) {
      const r = scroller.getBoundingClientRect();
      const sx = (scroller.scrollLeft + anchor.x - r.left - frame.offsetLeft) / prev;
      const sy = (scroller.scrollTop + anchor.y - r.top - frame.offsetTop) / prev;
      keep = { sx, sy, ox: anchor.x - r.left, oy: anchor.y - r.top };
    }
    zoom = nz;
    sizeFrame();
    drawOverlay();
    const opt = [...zoomSel.options].find((o) => Number(o.value) === nz);
    if (opt) zoomSel.value = opt.value;
    else {
      zoomSel.querySelector('.custom')?.remove();
      const o = h('option', { class: 'custom', value: String(nz), text: `${Math.round(nz * 100)}%` });
      zoomSel.appendChild(o);
      zoomSel.value = o.value;
    }
    if (keep) {
      scroller.scrollLeft = frame.offsetLeft + keep.sx * nz - keep.ox;
      scroller.scrollTop = frame.offsetTop + keep.sy * nz - keep.oy;
    }
    ctx.onZoom?.(zoom);
  }

  function stepZoom(dir) {
    const i = ZOOM_STEPS.findIndex((z) => z >= zoom - 1e-6);
    const idx = dir > 0 ? (ZOOM_STEPS[i] > zoom + 1e-6 ? i : i + 1) : (i <= 0 ? 0 : i - 1);
    setZoom(ZOOM_STEPS[Math.max(0, Math.min(ZOOM_STEPS.length - 1, idx))]);
  }

  function zoomFit() {
    const scr = screen();
    if (!scr) return;
    const w = scroller.clientWidth - 80;
    const hgt = scroller.clientHeight - 80;
    if (w <= 0 || hgt <= 0) return;
    setZoom(Math.min(1, Math.floor(Math.min(w / scr.width, hgt / scr.height) * 100) / 100));
    zoomSel.value = 'fit';
  }

  // ---------------------------------------------------------------- pointer
  const toScreen = (e) => {
    const r = frame.getBoundingClientRect();
    return [(e.clientX - r.left) / zoom, (e.clientY - r.top) / zoom];
  };

  function elementAt(target) {
    const g = target instanceof Element ? target.closest('.mc-el') : null;
    return g && host.contains(g) ? g.dataset.id : null;
  }

  let gesture = null;

  scroller.addEventListener('pointerdown', (e) => {
    hideCard();
    if (testing) return; // the running screen handles its own clicks
    if (e.button === 1 || (e.button === 0 && spaceDown)) {
      gesture = { type: 'pan', client: [e.clientX, e.clientY], scroll: [scroller.scrollLeft, scroller.scrollTop] };
      scroller.classList.add('st-panning');
      scroller.setPointerCapture(e.pointerId);
      e.preventDefault();
      return;
    }
    if (e.button !== 0) return;
    if (editingText) commitText();
    // Clicks on the scroll bars are not marquee starts.
    if (e.target === scroller && (e.offsetX >= scroller.clientWidth || e.offsetY >= scroller.clientHeight)) return;
    scroller.focus({ preventScroll: true });
    const [sx, sy] = toScreen(e);
    if (tool === 'pipe') {
      addDraftPoint(sx, sy, e.shiftKey);
      e.preventDefault();
      return;
    }
    const vertex = e.target.dataset?.vertex;
    const insert = e.target.dataset?.insert;
    if ((vertex !== undefined || insert !== undefined) && selection.length === 1) {
      const el = elementById(selection[0]);
      let pts = absolutePoints(el);
      let index = Number(vertex);
      if (insert !== undefined) {
        const i = Number(insert);
        const mid = [tidy((pts[i][0] + pts[i + 1][0]) / 2), tidy((pts[i][1] + pts[i + 1][1]) / 2)];
        pts = [...pts.slice(0, i + 1), mid, ...pts.slice(i + 1)];
        index = i + 1;
      }
      gesture = { type: 'vertex', orig: clone(el), pts, current: pts, index, inserted: insert !== undefined, changed: insert !== undefined };
      scroller.setPointerCapture(e.pointerId);
      e.preventDefault();
      return;
    }
    const handle = e.target.dataset?.handle;
    if (handle && selection.length === 1) {
      const el = elementById(selection[0]);
      gesture = { type: 'resize', handle, start: [sx, sy], orig: clone(el) };
    } else if (e.target.dataset?.rotate && selection.length === 1) {
      const el = elementById(selection[0]);
      gesture = { type: 'rotate', orig: clone(el), centre: [el.x + el.w / 2, el.y + el.h / 2] };
    } else {
      const id = elementAt(e.target);
      if (id) {
        const additive = e.shiftKey || e.ctrlKey || e.metaKey;
        if (additive) {
          setSelection(selection.includes(id) ? selection.filter((x) => x !== id) : [...selection, id]);
          if (!selection.includes(id)) return;
        } else if (!selection.includes(id)) setSelection([id]);
        else if (selection[0] !== id && !additive) {
          // Clicking an already selected element makes it the primary (alignment reference).
          setSelection([id, ...selection.filter((x) => x !== id)]);
        }
        gesture = { type: 'move', start: [sx, sy], client: [e.clientX, e.clientY], orig: selected().map(clone), moved: false, copy: e.altKey };
      } else {
        gesture = { type: 'marquee', start: [sx, sy], client: [e.clientX, e.clientY], additive: e.shiftKey || e.ctrlKey, base: [...selection] };
      }
    }
    scroller.setPointerCapture(e.pointerId);
    e.preventDefault();
  });

  scroller.addEventListener('pointermove', (e) => {
    const [sx, sy] = toScreen(e);
    if (gesture?.type === 'pan') {
      scroller.scrollLeft = gesture.scroll[0] - (e.clientX - gesture.client[0]);
      scroller.scrollTop = gesture.scroll[1] - (e.clientY - gesture.client[1]);
      return;
    }
    if (!gesture && tool === 'pipe') {
      if (draft) {
        let p = [snap(sx, prefs.gridSize, prefs.snap), snap(sy, prefs.gridSize, prefs.snap)];
        if (e.shiftKey) p = constrain45(draft.points[draft.points.length - 1], p);
        draft.cursor = p;
        drawOverlay();
      }
      return;
    }
    if (!gesture) {
      const id = elementAt(e.target);
      if (id !== hoverId) {
        hoverId = id;
        if (!testing) drawOverlay();
        scheduleCard(id, e);
      } else if (!card.hidden) placeCard(e);
      return;
    }
    if (gesture.type === 'vertex') { vertexGesture(e, sx, sy); return; }
    if (gesture.type === 'move') moveGesture(e, sx, sy);
    else if (gesture.type === 'resize') resizeGesture(e, sx, sy);
    else if (gesture.type === 'rotate') rotateGesture(e, sx, sy);
    else if (gesture.type === 'marquee') marqueeGesture(e, sx, sy);
  });

  const endGesture = (e) => {
    if (!gesture) return;
    const g = gesture;
    gesture = null;
    sizeTip.hidden = true;
    try { scroller.releasePointerCapture(e.pointerId); } catch { /* not captured */ }
    if (g.type === 'marquee') { drawOverlay(); return; }
    if (g.type === 'pan') { scroller.classList.remove('st-panning'); return; }
    if (g.type === 'vertex') {
      preview = null;
      if (!g.changed) { render(); return; }
      const fit = pipeFromPoints(g.current, g.orig.thickness || 20);
      store.edit(part(), g.inserted ? `Add a bend to ${g.orig.id}` : `Move a bend of ${g.orig.id}`, (scr) => {
        const el = scr.element.find((x) => x.id === g.orig.id);
        if (el) Object.assign(el, fit);
      });
      return;
    }
    const p = preview;
    preview = null;
    if (!p || !g.changed) {
      if (p) render();
      else drawOverlay();
      return;
    }
    if (g.type === 'move' && g.copy) {
      const els = g.orig.map((o) => ({ ...o, ...p[o.id] }));
      insertElements(els, 'Copy by dragging');
      return;
    }
    const label = g.type === 'move' ? (g.orig.length > 1 ? `Move ${g.orig.length} objects` : `Move ${g.orig[0].id}`)
      : g.type === 'resize' ? `Resize ${g.orig.id}` : `Rotate ${g.orig.id}`;
    const changed = store.edit(part(), label, (scr) => {
      for (const el of scr.element) {
        const q = p[el.id];
        if (!q) continue;
        if (q.w !== undefined && (q.w !== el.w || q.h !== el.h)) resizeElementTo(el, q.w, q.h);
        if (q.x !== undefined) el.x = tidy(q.x);
        if (q.y !== undefined) el.y = tidy(q.y);
        if (q.rotation !== undefined) el.rotation = q.rotation;
        if (!el.rotation) delete el.rotation;
      }
    });
    if (!changed) render();
  };
  scroller.addEventListener('pointerup', endGesture);
  scroller.addEventListener('pointercancel', endGesture);
  scroller.addEventListener('pointerleave', () => {
    hideCard();
    if (!gesture && hoverId) { hoverId = null; drawOverlay(); }
  });
  scroller.addEventListener('scroll', () => hideCard(), { passive: true });

  function vertexGesture(e, sx, sy) {
    const g = gesture;
    const pts = g.pts.map((p) => [...p]);
    let p = [snap(sx, prefs.gridSize, prefs.snap), snap(sy, prefs.gridSize, prefs.snap)];
    if (e.shiftKey) {
      const ref = pts[g.index - 1] ?? pts[g.index + 1];
      if (ref) p = constrain45(ref, p);
    }
    pts[g.index] = p;
    g.current = pts;
    g.changed = true;
    preview = { [g.orig.id]: pipeFromPoints(pts, g.orig.thickness || 20) };
    previewRender();
    showTip(e, `${tidy(p[0])}, ${tidy(p[1])}`);
  }

  // ---------------------------------------------------------------- pipelines: draw, bends
  function setTool(next) {
    if (testing && next !== 'select') return;
    tool = next;
    draft = null;
    scroller.classList.toggle('st-tool-pipe', tool === 'pipe');
    penBtn.classList.toggle('on', tool === 'pipe');
    if (tool === 'pipe') {
      setSelection([]);
      ctx.log?.('Draw a pipeline: click to add bends (Shift: 45°), double-click or Enter to finish, Backspace removes the last bend, Esc cancels');
    }
    drawOverlay();
    ctx.onTool?.(tool);
  }

  function addDraftPoint(sx, sy, shift) {
    let p = [snap(sx, prefs.gridSize, prefs.snap), snap(sy, prefs.gridSize, prefs.snap)];
    if (!draft) {
      draft = { points: [p], cursor: p };
    } else {
      const last = draft.points[draft.points.length - 1];
      if (shift) p = constrain45(last, p);
      if (Math.hypot(p[0] - last[0], p[1] - last[1]) < 1) return; // second click of a double-click
      draft.points.push(p);
    }
    drawOverlay();
  }

  function finishPipe() {
    if (!draft || draft.points.length < 2) {
      draft = null;
      drawOverlay();
      return;
    }
    const el = newElement('pipeline', store.project);
    Object.assign(el, pipeFromPoints(draft.points, el.thickness || 26));
    let id = null;
    store.edit(part(), 'Draw pipeline', (scr) => {
      el.id = nextId(scr, prefixFor(el));
      id = el.id;
      scr.element.push(el);
    });
    draft = null;
    setTool('select');
    setSelection([id]);
    ctx.log?.(`Drew pipeline ${id} with ${el.points.length} points; drag its bends to adjust, bind a tag to animate the flow`);
  }

  function removeBend(index) {
    const el = elementById(selection[0]);
    if (!el || el.kind !== 'pipeline') return;
    const pts = absolutePoints(el);
    if (pts.length <= 2) { toast('A pipeline needs at least two points', { kind: 'warn' }); return; }
    pts.splice(index, 1);
    const fit = pipeFromPoints(pts, el.thickness || 20);
    store.edit(part(), `Remove a bend of ${el.id}`, (scr) => { Object.assign(scr.element.find((x) => x.id === el.id), fit); });
  }

  function addBendAt(el, at) {
    const pts = absolutePoints(el);
    const seg = nearestSegment(pts, at);
    if (seg.index < 0) return;
    pts.splice(seg.index + 1, 0, [tidy(seg.at[0]), tidy(seg.at[1])]);
    const fit = pipeFromPoints(pts, el.thickness || 20);
    store.edit(part(), `Add a bend to ${el.id}`, (scr) => { Object.assign(scr.element.find((x) => x.id === el.id), fit); });
    setSelection([el.id]);
  }

  // ---------------------------------------------------------------- text in place (labels, buttons)
  let editingText = null;
  function editText(el) {
    if (editingText) commitText();
    const b = bounds(el);
    const input = h('textarea', { class: 'st-inline-text', spellcheck: 'false', 'aria-label': `Text of ${el.id}` });
    input.value = el.text ?? '';
    Object.assign(input.style, {
      left: `${b.x * zoom}px`, top: `${b.y * zoom}px`,
      width: `${Math.max(180, b.w * zoom)}px`, minHeight: `${Math.max(30, b.h * zoom)}px`,
      fontSize: `${Math.max(12, Math.min(28, 15 * zoom))}px`,
    });
    frame.appendChild(input);
    // Grow with the text (labels may have several lines).
    const fit = () => { input.style.height = 'auto'; input.style.height = `${input.scrollHeight + 2}px`; };
    input.addEventListener('input', fit);
    requestAnimationFrame(fit);
    editingText = { id: el.id, input, before: input.value };
    input.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); commitText(); scroller.focus({ preventScroll: true }); }
      if (e.key === 'Escape') { e.preventDefault(); cancelText(); scroller.focus({ preventScroll: true }); }
    });
    input.addEventListener('blur', () => commitText());
    input.focus();
    input.select();
  }

  function commitText() {
    const t = editingText;
    if (!t) return;
    editingText = null;
    t.input.remove();
    const text = t.input.value;
    if (text === t.before) return;
    store.edit(part(), `Edit text of ${t.id}`, (scr) => {
      const el = scr.element.find((x) => x.id === t.id);
      if (el) el.text = text;
    });
  }

  function cancelText() {
    const t = editingText;
    editingText = null;
    t?.input.remove();
  }

  // ---------------------------------------------------------------- tags from the canvas
  async function bindTagAt(el, clientX, clientY) {
    const anchor = h('div', { style: { position: 'fixed', left: `${clientX}px`, top: `${clientY}px`, width: '1px', height: '1px' } });
    document.body.appendChild(anchor);
    try {
      const trend = el.kind === 'trend' || el.kind === 'chart';
      const picked = await pickTag(anchor, store.project.tags, { current: trend ? '' : (el.tag ?? ''), allowNone: !trend });
      if (picked === null) return;
      store.edit(part(), trend ? `Add pen ${picked} to ${el.id}` : picked ? `Bind ${picked} to ${el.id}` : `Unbind ${el.id}`, (scr) => {
        const x = scr.element.find((e) => e.id === el.id);
        if (!x) return;
        if (trend) { if (picked) x.tags = [...new Set([...(x.tags ?? []), picked])]; } else if (picked) x.tag = picked; else delete x.tag;
      });
      setSelection([el.id]);
    } finally {
      anchor.remove();
    }
  }

  // ---------------------------------------------------------------- hover cards (tag, live value, actions)
  function scheduleCard(id, e) {
    clearTimeout(hoverTimer);
    card.hidden = true;
    if (!id || gesture) return;
    const pos = { clientX: e.clientX, clientY: e.clientY };
    hoverTimer = setTimeout(() => showCard(id, pos), 450);
  }

  function hideCard() {
    clearTimeout(hoverTimer);
    card.hidden = true;
    card.dataset.id = '';
  }

  function placeCard(e) {
    const r = scroller.getBoundingClientRect();
    let left = e.clientX - r.left + scroller.scrollLeft + 14;
    let top = e.clientY - r.top + scroller.scrollTop + 18;
    const maxLeft = scroller.scrollLeft + scroller.clientWidth - card.offsetWidth - 8;
    const maxTop = scroller.scrollTop + scroller.clientHeight - card.offsetHeight - 8;
    if (left > maxLeft) left = Math.max(scroller.scrollLeft + 4, e.clientX - r.left + scroller.scrollLeft - card.offsetWidth - 14);
    if (top > maxTop) top = Math.max(scroller.scrollTop + 4, e.clientY - r.top + scroller.scrollTop - card.offsetHeight - 14);
    card.style.left = `${left}px`;
    card.style.top = `${top}px`;
  }

  function showCard(id, pos) {
    const el = elementById(id);
    if (!el || gesture) return;
    card.dataset.id = id;
    fillCard(el);
    card.hidden = false;
    placeCard(pos);
  }

  function fillCard(el) {
    const tags = new Map(store.project.tags.map((t) => [t.name, t]));
    const rows = elementRefs(el).map((ref) => {
      const sample = values.get(ref.tag);
      const def = tags.get(ref.tag);
      const v = sample ? formatValue(sample.v, { format: el.kind === 'display' ? el.format : undefined }) : (def ? '—' : 'missing tag');
      const age = sample?.ts ? formatAge(Date.now() - sample.ts) : '';
      return h('div', { class: 'row' },
        h('span', { class: 'tag', text: ref.tag }),
        h('span', { class: `val q-${sample?.q ?? 'none'}`, text: `${v}${el.kind === 'display' && el.unit && sample ? ` ${el.unit}` : ''}` }),
        h('span', { class: 'meta', text: [ref.role, sample?.q && sample.q !== 'good' ? sample.q : '', age ? `${age} ago` : ''].filter(Boolean).join(' · ') }));
    });
    const opens = (el.on_click ?? []).filter((c) => c.action === 'open-screen').map((c) => `opens ${c.screen}`);
    card.replaceChildren(...[
      h('div', { class: 'head' }, icon(KIND_INFO[el.kind]?.icon ?? 'symbol'), h('b', { text: el.id }), h('span', { text: KIND_INFO[el.kind]?.title ?? el.kind })),
      el.text ? h('div', { class: 'text', text: `“${el.text}”` }) : null,
      ...rows,
      opens.length ? h('div', { class: 'meta', text: opens.join(', ') }) : null,
      h('div', { class: 'hint', text: testing ? '' : (el.kind === 'label' || el.kind === 'button' ? 'Double-click to edit the text · right-click for more' : 'Right-click to bind a tag and more') }),
    ].filter(Boolean));
  }

  // ---------------------------------------------------------------- Test mode
  function setTesting(on) {
    if (on === testing) return;
    if (editingText) commitText();
    if (on) setTool('select');
    testing = on;
    hideCard();
    setSelection([]);
    doc.classList.toggle('st-testing', on);
    testBar.hidden = !on;
    testBtn.classList.toggle('on', on);
    penBtn.disabled = on;
    render();
    scroller.focus({ preventScroll: true });
    ctx.onTest?.(on);
    ctx.log?.(on ? `Testing ${name}: clicks and entries operate the running project` : `Stopped testing ${name}`);
  }

  /** Commands of the running screen while testing: writes go to the runtime, navigation opens the screen. */
  async function testCommand(cmd) {
    if (cmd.action === 'open-screen') {
      ctx.openScreen?.(cmd.screen, { test: true });
      return;
    }
    if (cmd.action === 'write-tag') {
      const def = store.project.tags.find((t) => t.name === cmd.tag);
      if (!def) { toast(`Tag ${cmd.tag} does not exist`, { kind: 'error' }); return; }
      let value;
      try {
        value = parseInputValue(cmd.value, def.type, store.project.meta?.culture);
      } catch (err) {
        toast(`${cmd.tag}: ${err.message}`, { kind: 'error' });
        return;
      }
      const res = await (ctx.live?.write?.(cmd.tag, value, cmd.mode ?? 'set') ?? Promise.resolve({ ok: false, error: 'no runtime connection' }));
      if (res.ok) toast(`${cmd.tag} ← ${cmd.value}${cmd.mode && cmd.mode !== 'set' ? ` (${cmd.mode})` : ''}`, { kind: 'ok', timeout: 2000 });
      else toast(`Write to ${cmd.tag} failed: ${res.error}`, { kind: 'error' });
      return;
    }
    toast(`"${cmd.action}" does not run while testing in the studio`, { kind: 'info' });
  }

  function moveGesture(e, sx, sy) {
    const g = gesture;
    if (!g.moved && Math.hypot(e.clientX - g.client[0], e.clientY - g.client[1]) < 3) return;
    g.moved = true;
    let dx = sx - g.start[0];
    let dy = sy - g.start[1];
    const prim = g.orig[0];
    if (prefs.snap && !e.altKey) {
      dx = snap(prim.x + dx, prefs.gridSize) - prim.x;
      dy = snap(prim.y + dy, prefs.gridSize) - prim.y;
    }
    const guides = [];
    if (prefs.guides && !e.altKey) {
      const moved = g.orig.map((o) => ({ ...o, x: o.x + dx, y: o.y + dy }));
      const adj = smartGuides(moved, guides);
      dx += adj[0];
      dy += adj[1];
    }
    preview = {};
    for (const o of g.orig) {
      const x = tidy(o.x + dx);
      const y = tidy(o.y + dy);
      preview[o.id] = { x, y };
      const node = view?.elementNode(o.id);
      if (node && !g.copy) node.setAttribute('transform', placeTransform({ ...o, x, y }));
    }
    g.changed = dx !== 0 || dy !== 0;
    drawOverlay();
    drawGuides(guides);
    if (g.copy) for (const o of g.orig) layer.appendChild(polygon({ ...o, ...preview[o.id] }, 'st-drop-ghost'));
    showTip(e, `X ${tidy(prim.x + dx)}  Y ${tidy(prim.y + dy)}${g.copy ? '  (copy)' : ''}`);
  }

  /** Snaps the moving selection's edges / centres to other elements' within 5 px. */
  function smartGuides(moving, out) {
    const u = unionBounds(moving);
    const ids = new Set(moving.map((m) => m.id));
    const scr = screen();
    const others = scr.element.filter((el) => !ids.has(el.id)).map(bounds);
    others.push({ x: 0, y: 0, w: scr.width, h: scr.height });
    const tol = 5 / zoom;
    const xs = [u.x, u.x + u.w / 2, u.x + u.w];
    const ys = [u.y, u.y + u.h / 2, u.y + u.h];
    let bestX = null;
    let bestY = null;
    for (const b of others) {
      for (const tx of [b.x, b.x + b.w / 2, b.x + b.w]) {
        for (const mx of xs) {
          const d = tx - mx;
          if (Math.abs(d) <= tol && (!bestX || Math.abs(d) < Math.abs(bestX.d))) bestX = { d, at: tx, b };
        }
      }
      for (const ty of [b.y, b.y + b.h / 2, b.y + b.h]) {
        for (const my of ys) {
          const d = ty - my;
          if (Math.abs(d) <= tol && (!bestY || Math.abs(d) < Math.abs(bestY.d))) bestY = { d, at: ty, b };
        }
      }
    }
    if (bestX) out.push({ x1: bestX.at, x2: bestX.at, y1: Math.min(u.y, bestX.b.y), y2: Math.max(u.y + u.h, bestX.b.y + bestX.b.h) });
    if (bestY) out.push({ y1: bestY.at, y2: bestY.at, x1: Math.min(u.x, bestY.b.x), x2: Math.max(u.x + u.w, bestY.b.x + bestY.b.w) });
    return [bestX?.d ?? 0, bestY?.d ?? 0];
  }

  function drawGuides(list) {
    for (const gl of list) layer.appendChild(s('line', { class: 'st-guide', ...gl }));
  }

  let rafPending = false;
  function previewRender() {
    if (rafPending) return;
    rafPending = true;
    requestAnimationFrame(() => {
      rafPending = false;
      if (preview) render();
    });
  }

  function resizeGesture(e, sx, sy) {
    const g = gesture;
    const o = g.orig;
    const r = resizeRect(o, g.handle, sx - g.start[0], sy - g.start[1], {
      keepAspect: e.shiftKey,
      grid: prefs.snap && !e.altKey && !o.rotation ? prefs.gridSize : 0,
    });
    if (prefs.snap && !e.altKey && !o.rotation) {
      // Snap the moving edges' positions too, not just the size.
      if (g.handle.includes('w')) { const nx = snap(r.x, prefs.gridSize); r.w += r.x - nx; r.x = nx; }
      if (g.handle.includes('n')) { const ny = snap(r.y, prefs.gridSize); r.h += r.y - ny; r.y = ny; }
    }
    const next = { x: tidy(r.x), y: tidy(r.y), w: tidy(Math.max(1, r.w)), h: tidy(Math.max(1, r.h)) };
    preview = { [o.id]: next };
    if (o.kind === 'pipeline' || (o.kind === 'shape' && o.points)) preview[o.id].points = scalePoints(o.points ?? [], o.w, o.h, next.w, next.h);
    g.changed = true;
    previewRender();
    showTip(e, `W ${next.w}  H ${next.h}`);
  }

  function rotateGesture(e, sx, sy) {
    const g = gesture;
    let a = angleFrom(g.centre[0], g.centre[1], sx, sy);
    a = e.shiftKey ? a : Math.round(a / 15) * 15 % 360;
    if (e.altKey) a = Math.round(a);
    preview = { [g.orig.id]: { rotation: a } };
    const node = view?.elementNode(g.orig.id);
    if (node) node.setAttribute('transform', placeTransform({ ...g.orig, rotation: a }));
    g.changed = a !== (g.orig.rotation || 0);
    drawOverlay();
    showTip(e, `${a}°${e.shiftKey ? '' : '  (Shift: free)'}`);
  }

  function marqueeGesture(e, sx, sy) {
    const g = gesture;
    if (Math.hypot(e.clientX - g.client[0], e.clientY - g.client[1]) < 3) return;
    const r = rectFrom(g.start[0], g.start[1], sx, sy);
    // Left-to-right selects what is fully inside; right-to-left what it touches (CAD convention).
    const touch = sx < g.start[0];
    const hits = screen().element.filter((el) => (touch ? intersects(r, bounds(el)) : contains(r, bounds(el)))).map((el) => el.id);
    selection = g.additive ? [...new Set([...g.base, ...hits])] : hits;
    drawOverlay();
    layer.appendChild(s('rect', { class: 'st-marquee', x: r.x, y: r.y, width: r.w, height: r.h, ...(touch ? { 'stroke-dasharray': '1 2' } : {}) }));
    notifySelection();
  }

  function showTip(e, text) {
    const r = scroller.getBoundingClientRect();
    sizeTip.hidden = false;
    sizeTip.textContent = text;
    sizeTip.style.left = `${e.clientX - r.left + scroller.scrollLeft + 14}px`;
    sizeTip.style.top = `${e.clientY - r.top + scroller.scrollTop + 16}px`;
  }

  function placeTransform(el) {
    const rot = el.rotation ? ` rotate(${el.rotation} ${el.w / 2} ${el.h / 2})` : '';
    return `translate(${el.x} ${el.y})${rot}`;
  }

  scroller.addEventListener('wheel', (e) => {
    if (!e.ctrlKey) return;
    e.preventDefault();
    setZoom(zoom * Math.exp(-e.deltaY * 0.0015), { x: e.clientX, y: e.clientY });
  }, { passive: false });

  scroller.addEventListener('dblclick', (e) => {
    if (testing) return;
    if (tool === 'pipe') { finishPipe(); return; }
    const vertex = e.target.dataset?.vertex;
    if (vertex !== undefined && selection.length === 1) { removeBend(Number(vertex)); return; }
    const id = elementAt(e.target);
    const el = id && elementById(id);
    if (el && (el.kind === 'label' || el.kind === 'button')) { setSelection([id]); editText(el); return; }
    if (id) ctx.onActivate?.({ editor: api, id });
  });

  scroller.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    hideCard();
    if (testing) {
      showMenu([{ label: 'Stop Testing', icon: 'test', kbd: 'Esc', run: () => setTesting(false) }], e.clientX, e.clientY);
      return;
    }
    if (tool === 'pipe') {
      showMenu([
        { label: 'Finish Pipeline', kbd: 'Enter', disabled: !draft || draft.points.length < 2, run: finishPipe },
        { label: 'Cancel Drawing', kbd: 'Esc', run: () => setTool('select') },
      ], e.clientX, e.clientY);
      return;
    }
    const id = elementAt(e.target);
    if (id && !selection.includes(id)) setSelection([id]);
    const [sx, sy] = toScreen(e);
    const el = id ? elementById(id) : null;
    const c = ctx.commands;
    const item = (cid, label) => ({ label: label ?? c.get(cid)?.label, icon: c.get(cid)?.icon, kbd: c.kbd(cid), disabled: !c.enabled(cid), run: () => c.run(cid) });
    const here = [];
    if (el && TAG_KINDS.includes(el.kind)) {
      here.push({ label: el.kind === 'trend' || el.kind === 'chart' ? 'Add a Pen…' : el.tag ? `Change Tag (${el.tag})…` : 'Bind a Tag…', icon: 'tag', run: () => bindTagAt(el, e.clientX, e.clientY) });
    }
    const refs = el ? [...new Set(elementRefs(el).map((x) => x.tag))] : [];
    if (refs.length) here.push({ label: `Where Is ${refs[0]} Used?`, icon: 'where', run: () => ctx.whereUsed?.(refs[0]) });
    if (el && (el.kind === 'label' || el.kind === 'button' || el.kind === 'shape')) here.push({ label: 'Edit Text', icon: 'label', kbd: 'Double-click', run: () => editText(el) });
    if (el?.kind === 'pipeline' && !el.rotation) here.push({ label: 'Add a Bend Here', icon: 'pipeline', run: () => addBendAt(el, [sx, sy]) });
    const opens = (el?.on_click ?? []).find((x) => x.action === 'open-screen' && x.screen);
    if (opens) here.push({ label: `Open Screen ${opens.screen}`, icon: 'screen', run: () => ctx.openScreen?.(opens.screen) });
    if (!el) {
      const add = (kind, label, ic, variant) => ({ label, icon: ic, run: () => createAt({ kind, variant }, sx, sy) });
      here.push(
        { label: 'Paste Here', icon: 'paste', disabled: !clipboard.elements.length, run: () => insertElements(clipboard.elements, 'Paste here', { at: { x: tidy(sx), y: tidy(sy) } }) },
        add('label', 'Add a Text Here', 'label'), add('display', 'Add a Display Here', 'display'), add('button', 'Add a Button Here', 'button'),
        { label: 'Draw a Pipeline', icon: 'pen', kbd: 'P', run: () => setTool('pipe') });
    }
    here.push({ label: 'Test the Screen', icon: 'test', kbd: 'F9', run: () => setTesting(true) });
    showMenu([
      ...here, '-',
      item('edit.cut'), item('edit.copy'), item('edit.paste'), item('edit.duplicate'), item('edit.delete'), '-',
      item('format.front'), item('format.back'), item('format.forward'), item('format.backward'), '-',
      item('format.align-left'), item('format.align-center'), item('format.align-right'),
      item('format.align-top'), item('format.align-middle'), item('format.align-bottom'), '-',
      item('edit.select-all'), item('view.properties', 'Properties'),
    ], e.clientX, e.clientY);
  });

  // ---------------------------------------------------------------- drag and drop (ToolBox, Symbol Library, Tag Browser)
  let ghost = null;
  scroller.addEventListener('dragover', (e) => {
    const types = [...e.dataTransfer.types];
    if (!types.includes(DRAG_ELEMENT) && !types.includes(DRAG_TAG)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    const [sx, sy] = toScreen(e);
    ghost?.remove();
    const target = types.includes(DRAG_TAG) ? bindTarget(e.target) : null;
    if (target) {
      ghost = polygon(elementById(target), 'st-drop-ghost');
    } else {
      const sz = 60;
      ghost = s('rect', { class: 'st-drop-ghost', x: snap(sx - sz / 2, prefs.gridSize, prefs.snap), y: snap(sy - sz / 4, prefs.gridSize, prefs.snap), width: sz, height: sz / 2 });
    }
    layer.appendChild(ghost);
  });
  scroller.addEventListener('dragleave', () => { ghost?.remove(); ghost = null; });
  scroller.addEventListener('drop', (e) => {
    ghost?.remove();
    ghost = null;
    const [sx, sy] = toScreen(e);
    const elData = e.dataTransfer.getData(DRAG_ELEMENT);
    const tagData = e.dataTransfer.getData(DRAG_TAG);
    if (!elData && !tagData) return;
    e.preventDefault();
    scroller.focus({ preventScroll: true });
    if (tagData) {
      const target = bindTarget(e.target);
      if (target) {
        store.edit(part(), `Bind ${tagData} to ${target}`, (scr) => {
          const el = scr.element.find((x) => x.id === target);
          if (el.kind === 'trend' || el.kind === 'chart') el.tags = [...new Set([...(el.tags ?? []), tagData])];
          else el.tag = tagData;
        });
        setSelection([target]);
        return;
      }
      createAt({ kind: 'display', tag: tagData }, sx, sy);
      return;
    }
    try {
      createAt(JSON.parse(elData), sx, sy);
    } catch (err) {
      console.error('[studio] bad drop payload', err);
    }
  });

  /** Element under the pointer that can take a tag binding. */
  function bindTarget(target) {
    const id = elementAt(target);
    const el = id && elementById(id);
    return el && TAG_KINDS.includes(el.kind) ? id : null;
  }

  /** Creates an element from a ToolBox / Symbol Library / Tag Browser payload centred at (sx, sy). */
  function createAt(payload, sx, sy) {
    const el = newElement(payload.kind, store.project, payload.variant ?? payload.symbol ?? null);
    if (payload.symbol) el.symbol = payload.symbol;
    if (payload.size) [el.w, el.h] = payload.size;
    if (payload.tag) {
      el.tag = payload.tag;
      const unit = guessUnit(payload.tag);
      if (unit) el.unit = unit;
    }
    el.x = tidy(snap(sx - el.w / 2, prefs.gridSize, prefs.snap));
    el.y = tidy(snap(sy - el.h / 2, prefs.gridSize, prefs.snap));
    let id = null;
    store.edit(part(), `Add ${KIND_INFO[el.kind]?.title ?? el.kind}`, (scr) => {
      el.id = nextId(scr, prefixFor(el));
      id = el.id;
      scr.element.push(el);
    });
    setSelection([id]);
    ctx.log?.(`Added ${el.kind} ${id} to ${name}`);
  }

  /** Unit of another display bound to the same tag anywhere in the project. */
  function guessUnit(tag) {
    for (const scr of store.project.screens) {
      for (const el of scr.element ?? []) if (el.kind === 'display' && el.tag === tag && el.unit) return el.unit;
    }
    return '';
  }

  // ---------------------------------------------------------------- keyboard (canvas-local; app handles global shortcuts)
  scroller.addEventListener('keydown', (e) => {
    // Keys typed into the running screen's entry fields (Test mode) or the text editor are theirs.
    if (e.target !== scroller && e.target.closest?.('input, textarea, select, [contenteditable]')) return;
    if (e.key === ' ' && !e.repeat) {
      spaceDown = true;
      scroller.classList.add('st-pan-ready');
      e.preventDefault();
      return;
    }
    if (testing) {
      if (e.key === 'Escape') { e.preventDefault(); setTesting(false); }
      return;
    }
    if (tool === 'pipe') {
      if (e.key === 'Enter') { e.preventDefault(); finishPipe(); return; }
      if (e.key === 'Escape') { e.preventDefault(); if (draft) { draft = null; drawOverlay(); } else setTool('select'); return; }
      if (e.key === 'Backspace' || e.key === 'Delete') {
        e.preventDefault();
        e.stopPropagation();
        draft?.points.pop();
        if (!draft?.points.length) draft = null;
        drawOverlay();
        return;
      }
    }
    if ((e.key === 'p' || e.key === 'P') && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      setTool(tool === 'pipe' ? 'select' : 'pipe');
      return;
    }
    if (e.key === 'F2' && selection.length === 1) {
      const el = elementById(selection[0]);
      if (el && (el.kind === 'label' || el.kind === 'button')) { e.preventDefault(); editText(el); return; }
    }
    const arrows = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
    if (arrows[e.key] && !e.ctrlKey && !e.metaKey) {
      e.preventDefault();
      const step = e.shiftKey ? prefs.gridSize : 1;
      nudge(arrows[e.key][0] * step, arrows[e.key][1] * step);
    } else if (e.key === 'Escape') {
      setSelection([]);
    } else if (e.key === 'Tab') {
      e.preventDefault();
      const list = screen().element;
      if (!list.length) return;
      const i = list.findIndex((el) => el.id === selection[0]);
      const next = list[(i + (e.shiftKey ? -1 : 1) + list.length) % list.length];
      setSelection([next.id], { scroll: true });
    }
  });

  const spaceUp = (e) => {
    if (e.key !== ' ' || !spaceDown) return;
    spaceDown = false;
    scroller.classList.remove('st-pan-ready');
  };
  document.addEventListener('keyup', spaceUp);
  window.addEventListener('blur', () => spaceUp({ key: ' ' }));

  // ---------------------------------------------------------------- drawers (Objects / Tags Explorer)
  function toggleDrawer(which) {
    drawer = drawer === which ? null : which;
    tabObjects.classList.toggle('on', drawer === 'objects');
    tabTags.classList.toggle('on', drawer === 'tags');
    drawerEl.hidden = !drawer;
    renderDrawer();
  }

  function renderDrawer() {
    if (!drawer) return;
    const scr = screen();
    if (!scr) return;
    const sel = new Set(selection);
    if (drawer === 'objects') {
      const rows = [...scr.element].reverse().map((el) => {
        const refs = elementRefs(el).map((r) => r.tag);
        const tr = h('tr', { class: sel.has(el.id) ? 'selected' : '' },
          h('td', { class: 'rowhead' }, icon(KIND_INFO[el.kind]?.icon ?? 'symbol')),
          h('td', { class: 'ro', text: el.id }), h('td', { class: 'ro', text: el.kind }),
          h('td', { class: 'ro', text: el.text ?? el.symbol ?? el.source ?? '' }),
          h('td', { class: 'ro', text: refs.join(', ') }),
          h('td', { class: 'ro num-cell', text: `${tidy(el.x)}, ${tidy(el.y)}` }),
          h('td', { class: 'ro num-cell', text: `${tidy(el.w)} × ${tidy(el.h)}` }));
        tr.addEventListener('click', (e) => {
          setSelection(e.shiftKey || e.ctrlKey ? [...selection, el.id] : [el.id], { scroll: true });
        });
        return tr;
      });
      drawerEl.replaceChildren(h('table', { class: 'st-table' },
        h('thead', {}, h('tr', {}, ...['', 'Name', 'Type', 'Text / Symbol', 'Tags', 'Position', 'Size'].map((t) => h('th', { text: t })))),
        h('tbody', {}, rows)));
    } else {
      const uses = new Map();
      for (const el of scr.element) for (const r of elementRefs(el)) {
        if (!uses.has(r.tag)) uses.set(r.tag, []);
        uses.get(r.tag).push(el.id);
      }
      const tags = new Map(store.project.tags.map((t) => [t.name, t]));
      const rows = [...uses.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([tag, ids]) => {
        const def = tags.get(tag);
        const tr = h('tr', { class: ids.some((i) => sel.has(i)) ? 'selected' : '' },
          h('td', { class: 'rowhead' }, icon(def ? 'tag' : 'error')),
          h('td', { class: 'ro', text: tag }), h('td', { class: 'ro', text: def?.type ?? 'missing' }),
          h('td', { class: 'ro', text: def?.access ?? (def ? 'read' : '') }),
          h('td', { class: 'ro', text: def?.description ?? '' }),
          h('td', { class: 'ro', text: `${ids.length} × ${ids.slice(0, 6).join(', ')}${ids.length > 6 ? '…' : ''}` }));
        tr.addEventListener('click', () => setSelection(ids, { scroll: true }));
        return tr;
      });
      drawerEl.replaceChildren(rows.length ? h('table', { class: 'st-table' },
        h('thead', {}, h('tr', {}, ...['', 'Tag', 'Type', 'Access', 'Description', 'Used by'].map((t) => h('th', { text: t })))),
        h('tbody', {}, rows)) : h('div', { class: 'st-empty', text: 'No tags are used on this screen.' }));
    }
  }

  // ---------------------------------------------------------------- store events
  const offChanged = store.on('changed', ({ part: p }) => {
    if (p !== part()) {
      // Tag renames or new screens change how buttons and displays draw.
      if (p === 'tags') render();
      if (p === 'texts') { fillLangs(); render(); }
      return;
    }
    preview = null;
    const scr = screen();
    if (!scr) return;
    const valid = new Set(scr.element.map((e) => e.id));
    const before = selection.join('\n');
    selection = selection.filter((id) => valid.has(id));
    render();
    if (before !== selection.join('\n')) notifySelection();
    else ctx.onSelection?.({ editor: api, ids: [...selection], edited: true });
    if (drawer) renderDrawer();
  });

  const ro = new ResizeObserver(() => { if (zoomSel.value === 'fit') zoomFit(); });
  ro.observe(scroller);

  // ---------------------------------------------------------------- public API
  const api = {
    kind: 'screen',
    get part() { return part(); },
    get name() { return name; },
    get zoom() { return zoom; },
    el: doc,
    screen,
    selection: () => [...selection],
    selectedElements: () => selected().map(clone),
    select: (ids, opts) => setSelection(ids, opts),
    selectAll: () => setSelection(screen().element.map((e) => e.id)),
    focus: () => scroller.focus({ preventScroll: true }),
    refresh: render,
    redrawOverlay: drawOverlay,
    rename(next) { name = next; render(); },
    setValues(changes) {
      for (const [k, v] of changes instanceof Map ? changes : Object.entries(changes)) values.set(k, v);
      view?.update(changes);
      if (!card.hidden && card.dataset.id) {
        const el = elementById(card.dataset.id);
        if (el) fillCard(el);
      }
    },
    get testing() { return testing; },
    setTesting,
    toggleTest: () => setTesting(!testing),
    get tool() { return tool; },
    setTool,
    drawPipe: () => setTool(tool === 'pipe' ? 'select' : 'pipe'),
    editText: () => { const el = selected()[0]; if (el && (el.kind === 'label' || el.kind === 'button')) editText(el); },
    clearValues() { values = new Map(); render(); },
    tagsInUse: () => view?.tagsInUse() ?? new Set(),
    editElements,
    hasSelection: () => selection.length > 0,
    canPaste: () => clipboard.elements.length > 0,
    copy: copySelection,
    cut() { if (copySelection()) deleteSelection(); },
    paste,
    duplicate,
    deleteSelection,
    nudge,
    zorder,
    align: (how) => applyPatches(`Align ${how}`, align(selected(), how)),
    distribute: (axis) => applyPatches(axis === 'h' ? 'Distribute horizontally' : 'Distribute vertically', distribute(selected(), axis)),
    sameSize: (which) => applyPatches(`Make same ${which}`, sameSize(selected(), which)),
    centre: (axis) => applyPatches('Centre on screen', centreOnScreen(selected(), screen(), axis)),
    zoomIn: () => stepZoom(1),
    zoomOut: () => stepZoom(-1),
    zoomFit,
    zoom100: () => setZoom(1),
    setZoom,
    createAt,
    insertElements,
    destroy() {
      offChanged();
      ro.disconnect();
      clearTimeout(hoverTimer);
      document.removeEventListener('keyup', spaceUp);
      view?.destroy();
      doc.remove();
    },
  };

  render();
  requestAnimationFrame(() => zoomFit());
  return api;
}
