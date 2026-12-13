/**
 * Capture the rendered shape of a page, for tools/design-diff/diff-computed.mjs.
 *
 * This is NOT part of the tool. It is a snippet to paste into the DevTools console on the page
 * you want, or to hand to the Chrome tooling. The comparison stays dependency-free and reads
 * two JSON files from disk; this is the one step that touches a browser, and it is kept where a
 * human can see which tab it ran on.
 *
 * READ THIS BEFORE RUNNING IT. The href assertion below is in the same call as the capture on
 * purpose. Browser tooling evaluates against whichever page is *selected*, and a drifted
 * selection captures the wrong page in total silence. That mistake once produced an entire
 * reference file that was this app's own stylesheet, and every difference it reported was the
 * browser disagreeing with itself. Always pass `expectHref`, and never widen it to something
 * that would match both the mock and the app.
 *
 * Usage in the DevTools console:
 *
 *   copy(JSON.stringify(captureComputed({
 *     root: '#dc-root',
 *     expectHref: 'WohinHeute.dc.html',
 *   }), null, 1))
 *
 * Then paste over the capture file. See capture.md.
 */
function captureComputed({ root = 'body', expectHref = '' } = {}) {
  const href = document.location.href;
  if (!expectHref) throw new Error('refusing to capture without an expectHref: name the page you mean');
  if (!href.includes(expectHref)) {
    throw new Error('wrong page: expected an href containing ' + JSON.stringify(expectHref) + ', got ' + href);
  }

  // What a person can see. Box size is captured but compared only behind a flag: the app draws
  // real data where the mock drew invented data, so a longer German title legitimately makes a
  // wider box, and that is not drift.
  const PROPS = [
    'font-size', 'font-weight', 'font-family', 'letter-spacing', 'line-height',
    'text-align', 'text-transform', 'color', 'background-color',
    'padding', 'gap', 'border-radius', 'display',
  ];

  const rootEl = document.querySelector(root);
  if (!rootEl) throw new Error('root not found: ' + root);

  const elements = [];
  const walk = (el, depth) => {
    const cs = getComputedStyle(el);
    // `display: none` and `opacity: 0` hide the whole subtree, so stop. `visibility: hidden`
    // and a zero-sized box do NOT: a hidden container can hold a `visibility: visible` child,
    // and a `display: contents` wrapper generates no box of its own while its children are on
    // screen. Skip recording those, but keep walking, or visible elements go missing.
    if (cs.display === 'none' || cs.opacity === '0') return;
    const rect = el.getBoundingClientRect();
    const skipSelf = cs.visibility === 'hidden' || (rect.width === 0 && rect.height === 0);
    if (skipSelf) {
      for (const child of el.children) walk(child, depth + 1);
      return;
    }
    // Own text only — the direct child text nodes. Using textContent would give every ancestor
    // the whole subtree's prose and make the text useless as an identity.
    const text = Array.from(el.childNodes)
      .filter((n) => n.nodeType === 3)
      .map((n) => n.textContent)
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim();
    const style = {};
    for (const p of PROPS) style[p] = cs.getPropertyValue(p);
    elements.push({
      depth,
      tag: el.tagName.toLowerCase(),
      text,
      style,
      box: { w: Math.round(rect.width), h: Math.round(rect.height) },
    });
    for (const child of el.children) walk(child, depth + 1);
  };
  walk(rootEl, 0);

  return { href, root, captured: new Date().toISOString(), elements };
}
