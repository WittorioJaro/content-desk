// The one way a piece of UI is rebuilt from state: only when what it shows has changed (its key), and never
// under the user's hand. State arrives many times a second (audio levels, clocks, progress); a list rebuilt on
// every update swallows clicks (mousedown and mouseup land on different elements), closes dropdowns and loses
// hover. Keys hold what a section shows as controls; fast-changing numbers are updated in place instead.

let downIn = null;
const settled = new Set();
const flush = () => { for (const f of settled) f(); };
addEventListener('pointerdown', (e) => { downIn = e.target; }, true);
// Catch up after the click has been delivered (pointerup, mouseup and click run in one task; a rebuild in
// between would still swallow the click).
const release = () => { if (downIn) { downIn = null; setTimeout(flush, 0); } };
addEventListener('pointerup', release, true);
addEventListener('pointercancel', release, true);
// Native menus (a <select>'s list, the right-click menu) and releases outside the window eat the pointerup;
// without these the pane would stay "held" until the next click.
addEventListener('change', release, true);
addEventListener('contextmenu', release, true);
addEventListener('blur', release);
addEventListener('pointermove', (e) => { if (downIn && e.buttons === 0) release(); }, true);
addEventListener('focusout', () => setTimeout(flush, 0), true);

/** Call `fn` whenever an interaction ends (pointer up, focus leaves), so a skipped rebuild catches up. */
export function onSettle(fn) { settled.add(fn); return () => settled.delete(fn); }

const TYPING = new Set(['text', 'search', 'email', 'url', 'number', 'password', 'tel']);
/** True while the pointer is down inside `container`, or one of its dropdowns or text fields has focus
 *  (a rebuild would close the dropdown, or take the caret and what you typed). */
export function interacting(container) {
  if (downIn && container.contains(downIn)) return true;
  const a = document.activeElement;
  if (!a || a === document.body || !container.contains(a)) return false;
  return a.tagName === 'SELECT' || a.tagName === 'TEXTAREA' || a.isContentEditable || (a.tagName === 'INPUT' && TYPING.has(a.type));
}

const keys = new WeakMap();
/** Rebuilds `container` with `build()` if `key` changed and nobody is using it; keeps its scroll position.
 *  Returns true if it rebuilt. */
export function rebuild(container, key, build) {
  if (keys.get(container) === key || interacting(container)) return false;
  keys.set(container, key);
  const scroll = container.scrollTop;
  container.replaceChildren();
  build();
  container.scrollTop = scroll;
  return true;
}

/** Forget `container`'s key, so the next rebuild() runs whatever the key. */
export function invalidate(container) { keys.delete(container); }
