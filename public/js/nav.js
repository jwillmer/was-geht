/**
 * The browser history behind the app: how far "Zurück" may go, and what it closes.
 *
 * The phone's back button has to close an open sheet or screen before it leaves the page. The
 * browser only knows entries, so every open layer has one of its own, a guard with the page's
 * address. Back takes the guard away and the layer closes; a layer closed another way takes its
 * guard along. `history.state` holds both counts, so a reload keeps them:
 *
 *   i  the number of the page since the app was opened: at 0 there is no page of ours to go back to
 *   g  the number of the guard on that page, 0 for the page itself
 *
 * No drawing here, and the window is passed in, so this can be tested without a browser.
 */
export function createNav({ window: win, layerCount, closeTopLayer, render, home }) {
  const { history, location } = win;
  let page = 0;
  let hash = location.hash;
  /** A `history.go` of ours is on its way: the entry under us is about to change. */
  let travelling = false;
  let queued = false;

  const state = () => history.state ?? {};
  const guards = () => state().g || 0;
  const travel = (by) => { travelling = true; history.go(by); };
  const stamp = () => history.replaceState({ i: page, g: 0 }, "");

  /** Brings the guards in line with what is open. */
  function settle() {
    queued = false;
    if (travelling) return;
    const spare = guards() - layerCount();
    if (spare > 0) travel(-spare);
    for (let n = spare; n < 0; n += 1) history.pushState({ i: page, g: guards() + 1 }, "");
  }

  /** Once per turn: Einstellungen closing and the household opening in its place is no change. */
  function layersChanged() {
    if (queued) return;
    queued = true;
    queueMicrotask(settle);
  }

  function navigate(to) {
    if (location.hash === to) { render(); return; }
    // From inside a layer the new page takes the guard's place, so back returns to the page the
    // layer was opened on.
    if (guards() > 0) location.replace(to);
    else location.hash = to;
  }

  function back() {
    if (page > 0) travel(-(1 + guards()));
    else navigate(home());
  }

  win.addEventListener("popstate", () => {
    // The page changed too: `hashchange` follows and takes it from there.
    if (location.hash !== hash) return;
    // A link to the page already on screen wipes the entry's state.
    if (state().i === undefined) stamp();
    page = state().i;
    // Counted first: closing the household screen opens Einstellungen again, and that one stays.
    if (!travelling) for (let n = layerCount() - guards(); n > 0; n -= 1) closeTopLayer();
    travelling = false;
    layersChanged();
  });

  win.addEventListener("hashchange", () => {
    hash = location.hash;
    travelling = false;
    // An entry with a number was there before: back, forward or a reload. Without one it is new.
    if (state().i === undefined) { page += 1; stamp(); } else page = state().i;
    render();
    layersChanged();
  });

  if (state().i === undefined) stamp();
  else page = state().i;
  // Reloaded with a sheet open: the sheet is gone, its guard is not.
  layersChanged();

  return { navigate, back, layersChanged };
}
