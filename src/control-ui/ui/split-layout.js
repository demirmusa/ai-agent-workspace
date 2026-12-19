/* Split layouts on window.AIWSUI.splitLayout: one owner for every view that shows panes side by side. A layout is a tree of
 * splits ({dir:'row'|'column',children,sizes}) whose leaves are panes ({id}); sizes are fractions that sum to 1. The terminal
 * workspaces (app/terminal-layout.js) and the editor groups (files/editor.js) keep their trees here and use the same pure tree
 * operations, the same DOM with resizable dividers, the same drop zones and drop preview, and the same pointer drag. Loaded after
 * ui/pan-zoom.js. */
(function (global) {
  'use strict';
  const t = value => global.AIWSI18n?.text(value) ?? value;

  // ---- The tree ----
  const ids = node => !node ? [] : node.id ? [node.id] : node.children.flatMap(ids);
  /** The tree without its sizes: equal shapes need no new DOM. */
  const shape = node => !node ? null : node.id ? node.id : [node.dir, node.children.map(shape)];
  /** Drops empty branches, unwraps single children, merges same-direction splits and rescales sizes to sum to 1. */
  function normalize(node) {
    if (!node || node.id) return node || null;
    const children = [], sizes = [];
    node.children.forEach((child, index) => {
      const next = normalize(child), size = Number(node.sizes?.[index]) > 0 ? Number(node.sizes[index]) : 1; if (!next) return;
      if (!next.id && next.dir === node.dir) next.children.forEach((grand, at) => { children.push(grand); sizes.push(size * next.sizes[at]); });
      else { children.push(next); sizes.push(size); }
    });
    if (children.length < 2) return children[0] || null;
    const total = sizes.reduce((sum, value) => sum + value, 0);
    return { dir: node.dir, children, sizes: sizes.map(value => value / total) };
  }
  /** A tree read from storage: unknown shapes and repeated ids are dropped. */
  function parse(value, seen = new Set()) {
    if (!value || typeof value !== 'object') return null;
    if (typeof value.id === 'string') { if (seen.has(value.id)) return null; seen.add(value.id); return { id: value.id }; }
    if (!['row', 'column'].includes(value.dir) || !Array.isArray(value.children)) return null;
    return normalize({ dir: value.dir, children: value.children.map(child => parse(child, seen)), sizes: Array.isArray(value.sizes) ? value.sizes : [] });
  }
  function remove(node, id) {
    if (!node || node.id) return node?.id === id ? null : node;
    return normalize({ dir: node.dir, children: node.children.map(child => remove(child, id)), sizes: node.sizes });
  }
  /** Exchanges two leaves; a tree that holds only one of them gets the other in its place. */
  const swap = (node, a, b) => !node ? node : node.id ? (node.id === a ? { id: b } : node.id === b ? { id: a } : node) : { ...node, children: node.children.map(child => swap(child, a, b)) };
  /** Places id on a side (left, right, top, bottom) of the target pane, or of the whole tree when target is null. */
  function insert(node, id, target, side) {
    const dir = side === 'left' || side === 'right' ? 'row' : 'column', before = side === 'left' || side === 'top', leaf = { id };
    const wrap = other => ({ dir, children: before ? [leaf, other] : [other, leaf], sizes: [.5, .5] });
    if (!node) return leaf;
    if (!target || !ids(node).includes(target)) {
      if (node.id || node.dir !== dir) return wrap(node);
      const size = 1 / (node.children.length + 1), sizes = node.sizes.map(value => value * (1 - size));
      return before ? { dir, children: [leaf, ...node.children], sizes: [size, ...sizes] } : { dir, children: [...node.children, leaf], sizes: [...sizes, size] };
    }
    const visit = current => {
      if (current.id) return current.id === target ? wrap(current) : current;
      const index = current.children.findIndex(child => child.id === target);
      if (index >= 0 && current.dir === dir) { const children = [...current.children], sizes = [...current.sizes], half = sizes[index] / 2, at = before ? index : index + 1; sizes[index] = half; children.splice(at, 0, leaf); sizes.splice(at, 0, half); return { dir, children, sizes }; }
      return { dir: current.dir, children: current.children.map(visit), sizes: current.sizes };
    };
    return normalize(visit(node));
  }
  /** Panes that arrive together without a saved tree fill a grid of up to four columns. */
  function grid(list) {
    if (list.length < 3) return normalize({ dir: 'row', children: list.map(id => ({ id })), sizes: list.map(() => 1) });
    const columns = Math.ceil(list.length / 2), rows = [list.slice(0, columns), list.slice(columns)];
    return normalize({ dir: 'column', children: rows.map(row => ({ dir: 'row', children: row.map(id => ({ id })), sizes: row.map(() => 1) })), sizes: [1, 1] });
  }
  const nodeAt = (root, path) => path.split('.').slice(1).map(Number).reduce((current, index) => current?.children?.[index], root);

  // ---- The DOM ----
  const cellsOf = element => [...element.children].filter(child => !child.classList.contains('split-resizer'));
  /** The DOM of a tree: leaf(id) gives each pane's element; a divider carries the path of its split and the index after it. */
  function build(node, leaf, path = 'root') {
    if (node.id) return leaf(node.id);
    const element = document.createElement('div'); element.className = `split split-${node.dir}`;
    node.children.forEach((child, index) => {
      if (index) {
        const handle = document.createElement('div'); handle.className = 'split-resizer'; handle.tabIndex = 0;
        handle.dataset.splitPath = path; handle.dataset.splitIndex = String(index);
        handle.setAttribute('role', 'separator'); handle.setAttribute('aria-orientation', node.dir === 'row' ? 'vertical' : 'horizontal'); handle.setAttribute('aria-label', t('Bölmeleri yeniden boyutlandır'));
        element.append(handle);
      }
      element.append(build(child, leaf, `${path}.${index}`));
    });
    return element;
  }
  function applySizes(element, node) {
    if (!element || !node || node.id) return;
    const cells = cellsOf(element);
    node.children.forEach((child, index) => { if (!cells[index]) return; cells[index].style.flex = `${node.sizes[index] * 1e4} 1 0`; applySizes(cells[index], child); });
    [...element.children].filter(child => child.classList.contains('split-resizer')).forEach((handle, at) => handle.setAttribute('aria-valuenow', String(Math.round(node.sizes.slice(0, at + 1).reduce((sum, value) => sum + value, 0) * 100))));
  }
  /** Draws a tree into a container; the DOM is rebuilt only when the shape changes (memo keeps the last shape), as moving a pane
   *  drops the focus inside it. Returns whether it was rebuilt. */
  function render(container, node, leaf, memo) {
    const key = JSON.stringify(shape(node)), rebuilt = key !== memo.key;
    if (rebuilt) { memo.key = key; container.replaceChildren(...(node ? [build(node, leaf)] : [])); if (node?.id) container.firstElementChild.style.flex = ''; }
    applySizes(container.firstElementChild, node);
    return rebuilt;
  }

  // ---- Resizing ----
  /** Drags a divider of root's tree: the two neighbours share their space, each keeping a usable minimum. onEnd runs once after. */
  function startResize(event, root, onEnd, minimum = { row: 160, column: 90 }) {
    const handle = event.target.closest('.split-resizer'), element = handle?.parentElement; if (!handle || event.button !== 0) return;
    const node = nodeAt(root, handle.dataset.splitPath), index = Number(handle.dataset.splitIndex);
    if (!node?.children?.[index]) return; event.preventDefault();
    const row = node.dir === 'row', cells = cellsOf(element), available = [...element.children].reduce((sum, child) => sum - (child.classList.contains('split-resizer') ? (row ? child.offsetWidth : child.offsetHeight) : 0), row ? element.clientWidth : element.clientHeight);
    const start = row ? event.clientX : event.clientY, before = node.sizes[index - 1], after = node.sizes[index], least = Math.min(.45 * (before + after), minimum[node.dir] / Math.max(1, available));
    element.classList.add('resizing'); try { handle.setPointerCapture?.(event.pointerId); } catch { /* Synthetic pointers cannot be captured. */ }
    const move = moveEvent => {
      const delta = ((row ? moveEvent.clientX : moveEvent.clientY) - start) / Math.max(1, available), next = Math.min(before + after - least, Math.max(least, before + delta));
      node.sizes[index - 1] = next; node.sizes[index] = before + after - next; applySizes(element, node);
    };
    const end = () => { handle.removeEventListener('pointermove', move); handle.removeEventListener('pointerup', end); handle.removeEventListener('pointercancel', end); element.classList.remove('resizing'); onEnd?.(); };
    handle.addEventListener('pointermove', move); handle.addEventListener('pointerup', end); handle.addEventListener('pointercancel', end);
  }
  /** Arrow keys on a focused divider move it by a twentieth of its split (Shift: a fifth); returns whether the key was handled. */
  function keyResize(event, root, onEnd) {
    const handle = event.target.closest?.('.split-resizer'); if (!handle) return false;
    const node = nodeAt(root, handle.dataset.splitPath), index = Number(handle.dataset.splitIndex); if (!node?.children?.[index]) return false;
    const keys = node.dir === 'row' ? ['ArrowLeft', 'ArrowRight'] : ['ArrowUp', 'ArrowDown'], direction = keys.indexOf(event.key); if (direction < 0) return false;
    event.preventDefault();
    const before = node.sizes[index - 1], after = node.sizes[index], step = (event.shiftKey ? .2 : .05) * (direction ? 1 : -1), least = .1 * (before + after);
    const next = Math.min(before + after - least, Math.max(least, before + step * (before + after)));
    node.sizes[index - 1] = next; node.sizes[index] = before + after - next; applySizes(handle.parentElement, node); onEnd?.();
    return true;
  }

  // ---- Dropping ----
  /** A part of a rectangle along one side; fraction of its width or height. */
  const part = (rect, side, fraction) => ({ left: side === 'right' ? rect.right - rect.width * fraction : rect.left, top: side === 'bottom' ? rect.bottom - rect.height * fraction : rect.top,
    width: side === 'left' || side === 'right' ? rect.width * fraction : rect.width, height: side === 'top' || side === 'bottom' ? rect.height * fraction : rect.height });
  /** Where a pane dropped on another pane lands: its middle is 'center', anywhere else the nearest side, previewed as that half. */
  function paneDrop(rect, x, y) {
    const px = (x - rect.left) / rect.width, py = (y - rect.top) / rect.height;
    if (px > .3 && px < .7 && py > .3 && py < .7) return { side: 'center', rect };
    const side = [['left', px], ['right', 1 - px], ['top', py], ['bottom', 1 - py]].sort((a, b) => a[1] - b[1])[0][0];
    return { side, rect: part(rect, side, .5) };
  }
  /** The thin band along the edges of an area: a pane dropped there goes along that whole edge, previewed as a quarter. */
  function edgeDrop(bounds, x, y, sides = ['left', 'right', 'top', 'bottom']) {
    if (x < bounds.left || x > bounds.right || y < bounds.top || y > bounds.bottom) return null;
    const edge = Math.min(28, bounds.width / 10, bounds.height / 10);
    const near = [['left', x - bounds.left], ['right', bounds.right - x], ['top', y - bounds.top], ['bottom', bounds.bottom - y]].filter(([side, distance]) => sides.includes(side) && distance < edge).sort((a, b) => a[1] - b[1])[0];
    return near ? { side: near[0], rect: part(bounds, near[0], .25) } : null;
  }
  const inside = (rect, x, y) => x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
  let indicator = null;
  /** The drop preview, one fixed overlay for every drag; it glides between zones by transform. */
  function showDrop(drop) {
    if (!drop) { if (indicator) indicator.hidden = true; return; }
    if (!indicator) { indicator = document.createElement('div'); indicator.className = 'split-drop'; indicator.setAttribute('aria-hidden', 'true'); }
    if (indicator.parentElement !== document.body) document.body.append(indicator);
    indicator.hidden = false; indicator.dataset.side = drop.side;
    Object.assign(indicator.style, { transform: `translate(${drop.rect.left}px,${drop.rect.top}px)`, width: `${drop.rect.width}px`, height: `${drop.rect.height}px` });
  }
  /** A pane dragged by its header or tab: past a few pixels the pointer moves it, target(x, y) names the drop under it (or null)
   *  and the preview follows; releasing calls onDrop(drop), Escape cancels. The click that the release of a drag fires is
   *  swallowed. While it lasts the root element carries `split-dragging`. onStart and onFinish bracket a drag that really moved. */
  function startDrag(event, { target, onDrop, onStart, onFinish }) {
    if (event.button !== 0) return;
    const startX = event.clientX, startY = event.clientY; let dragging = false, drop = null;
    const move = moveEvent => {
      if (!dragging) { if (Math.hypot(moveEvent.clientX - startX, moveEvent.clientY - startY) < 5) return; dragging = true; document.documentElement.classList.add('split-dragging'); onStart?.(); }
      moveEvent.preventDefault(); drop = target(moveEvent.clientX, moveEvent.clientY); showDrop(drop);
    };
    const finish = commit => {
      window.removeEventListener('pointermove', move, true); window.removeEventListener('pointerup', up, true); window.removeEventListener('pointercancel', cancel, true); window.removeEventListener('keydown', escape, true);
      showDrop(null); if (!dragging) return;
      document.documentElement.classList.remove('split-dragging'); onFinish?.();
      if (!commit) return;
      // The browser fires the click right after the release, before any timer.
      const swallow = clickEvent => { clickEvent.preventDefault(); clickEvent.stopPropagation(); };
      window.addEventListener('click', swallow, { capture: true, once: true }); setTimeout(() => window.removeEventListener('click', swallow, true), 0);
      if (drop) onDrop(drop);
    };
    const up = () => finish(true), cancel = () => finish(false), escape = keyEvent => { if (keyEvent.key === 'Escape') { keyEvent.preventDefault(); keyEvent.stopPropagation(); finish(false); } };
    // The drag follows the pointer on the window: pointer capture is not delivered reliably once it crosses other panes.
    window.addEventListener('pointermove', move, true); window.addEventListener('pointerup', up, true); window.addEventListener('pointercancel', cancel, true); window.addEventListener('keydown', escape, true);
  }

  global.AIWSUI = Object.freeze({ ...global.AIWSUI, splitLayout: Object.freeze({ ids, shape, normalize, parse, remove, swap, insert, grid, build, applySizes, render, startResize, keyResize, part, paneDrop, edgeDrop, inside, showDrop, startDrag }) });
})(window);
