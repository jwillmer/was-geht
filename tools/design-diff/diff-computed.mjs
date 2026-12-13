/**
 * Compare two computed-style captures and report the differences a person could see.
 *
 * The mock is the specification, but it has almost no stylesheet: 28 harness rules, and every
 * component styled by an inline `style` attribute written by the composer's `renderVals()`.
 * There are no author rules to read, so the earlier rule-by-rule stylesheet diff could not work
 * in either direction. What IS well defined on both sides is the *rendered* result, so that is
 * what is compared: for every visible element, what the browser actually computed.
 *
 * This tool never opens a browser. It reads two JSON captures from disk, made by pasting
 * `capture-computed.js` into the page. Keeping the capture out of the tool is deliberate — it
 * is the one step that can silently address the wrong page, and it belongs where a human can
 * see which tab it ran on. `capture.md` says how, and why that matters.
 *
 *   node tools/design-diff/diff-computed.mjs app-capture.json
 *   node tools/design-diff/diff-computed.mjs app.json --reference other-mock.json
 *   node tools/design-diff/diff-computed.mjs app.json --box       compare width/height too
 *   node tools/design-diff/diff-computed.mjs app.json --verbose   list the unpaired elements
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { sameValue } from './css-values.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const DEFAULT_REFERENCE = join(here, 'mock-computed.json');

/**
 * Box size is off by default. The app renders real data where the mock rendered invented data,
 * and a German event title of a different length legitimately produces a different width. A
 * width difference is therefore not evidence of drift unless someone is looking for it.
 */
const BOX_KEYS = ['w', 'h'];

/** A short, human name for an element in the report. */
function label(el) {
  const text = el.text ? ' ' + JSON.stringify(el.text.length > 44 ? el.text.slice(0, 43) + '…' : el.text) : '';
  return el.depth + ':' + el.tag + text;
}

/**
 * Name both sides when they are not the same shape. Text pairing deliberately ignores tag and
 * depth, so a mock `<span>` can pair with the app's `<button>` — which is usually the right
 * pairing, but it means `display` and `padding` differences may be about the wrapper rather than
 * the design. The reader needs to see that before treating it as work to do.
 */
function pairLabel(want, have) {
  const same = want.tag === have.tag && want.depth === have.depth;
  return label(want) + (same ? '' : '   [app ' + have.depth + ':' + have.tag + ']');
}

/**
 * Pair elements between the two captures.
 *
 * Text first: the same German string identifies the same element on both sides far more
 * reliably than position does, and it survives the two trees having different shapes.
 *
 * Then `depth|tag`, but ONLY where exactly one element on each side carries that key. The two
 * trees are not the same shape — the mock's composer wraps its output more deeply and not by a
 * constant amount, so the depth offset between matched elements measured 0, 2 and 3 on the same
 * pair of pages. Pairing greedily within an ambiguous group therefore lines up elements that
 * are not the same element, and every property they disagree on is reported as drift that does
 * not exist. Measured on the first real pair of captures, greedy pairing produced 17 matches of
 * which 1 was unambiguous, and every single one of them "differed". A rule that cannot tell two
 * candidates apart has to decline both.
 *
 * Anything unpaired is reported separately and does not fail the check: the two pages show
 * different data, so a count of rows legitimately differs.
 */
export function pair(reference, shipped) {
  const pairs = [];
  const takenRef = new Set();
  const takenApp = new Set();

  const groupBy = (elements, taken, key) => {
    const groups = new Map();
    elements.forEach((el, i) => {
      if (taken.has(i)) return;
      const k = key(el);
      if (k === null) return;
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(i);
    });
    return groups;
  };

  const joinOn = (key, { onlyIfUnambiguous = false } = {}) => {
    const refGroups = groupBy(reference, takenRef, key);
    const appGroups = groupBy(shipped, takenApp, key);
    for (const [k, refIdx] of refGroups) {
      const appIdx = appGroups.get(k);
      if (!appIdx) continue;
      // Unequal counts mean the group cannot be lined up: with "bis" twice in the mock and
      // once in the app there is no way to know which one it is, and pairing the first of each
      // reports a difference between two elements that are not the same element.
      if (refIdx.length !== appIdx.length) continue;
      if (onlyIfUnambiguous && refIdx.length !== 1) continue;
      for (let n = 0; n < refIdx.length; n++) {
        pairs.push([refIdx[n], appIdx[n]]);
        takenRef.add(refIdx[n]);
        takenApp.add(appIdx[n]);
      }
    }
  };

  joinOn((el) => (el.text ? 'text:' + el.text : null));
  joinOn((el) => el.depth + '|' + el.tag, { onlyIfUnambiguous: true });

  const unpairedRef = reference.map((_, i) => i).filter((i) => !takenRef.has(i));
  const unpairedApp = shipped.map((_, i) => i).filter((i) => !takenApp.has(i));
  return { pairs, unpairedRef, unpairedApp };
}

/** Compare two captures. Returns the differing pairs and whatever could not be paired. */
export function diffCaptures(reference, shipped, { box = false, ignore = [] } = {}) {
  const { pairs, unpairedRef, unpairedApp } = pair(reference.elements, shipped.elements);
  const skip = new Set(ignore);

  const changed = [];
  for (const [r, a] of pairs) {
    const want = reference.elements[r];
    const have = shipped.elements[a];
    const diffs = [];
    // The union of both sides' keys, not just the mock's: a property the app captured and the
    // mock did not would otherwise never be checked, which is how a stale fixture silently
    // stops covering a property someone has just added to the capture.
    for (const prop of new Set([...Object.keys(want.style), ...Object.keys(have.style)])) {
      if (skip.has(prop)) continue;
      if (!sameValue(want.style[prop], have.style[prop])) {
        diffs.push({ prop, want: want.style[prop] ?? null, have: have.style[prop] ?? null });
      }
    }
    if (box) {
      for (const k of BOX_KEYS) {
        if (skip.has('box.' + k)) continue;
        if (want.box?.[k] !== have.box?.[k]) diffs.push({ prop: 'box.' + k, want: want.box?.[k], have: have.box?.[k] });
      }
    }
    if (diffs.length) changed.push({ want, have, diffs });
  }

  return {
    changed,
    paired: pairs.length,
    unpairedRef: unpairedRef.map((i) => reference.elements[i]),
    unpairedApp: unpairedApp.map((i) => shipped.elements[i]),
  };
}

function readCapture(path) {
  const raw = readFileSync(path, 'utf8');
  // A capture returned as a string through the browser tooling arrives double-encoded.
  const parsed = JSON.parse(raw);
  const capture = typeof parsed === 'string' ? JSON.parse(parsed) : parsed;
  if (!Array.isArray(capture?.elements)) throw new Error(path + ' is not a capture: no `elements` array');
  return capture;
}

function main() {
  const args = process.argv.slice(2);
  const box = args.includes('--box');
  const verbose = args.includes('--verbose');
  const valueOf = (flag) => (args.indexOf(flag) === -1 ? null : args[args.indexOf(flag) + 1]);
  const referencePath = valueOf('--reference') ?? DEFAULT_REFERENCE;
  // Nothing is ignored by default. The flag exists so a known, explained mismatch can be set
  // aside for one run — the mock's webfonts CORS-fail, so its `font-family` reports the
  // composer's stack rather than the app's — without that judgement being baked into the tool.
  const ignore = (valueOf('--ignore') ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  const takesValue = new Set(['--reference', '--ignore']);
  const shippedPath = args.find((a, i) => !a.startsWith('--') && !takesValue.has(args[i - 1]));

  if (!shippedPath) {
    console.error('usage: node tools/design-diff/diff-computed.mjs <app-capture.json> [--reference mock.json] [--ignore font-family,...] [--box] [--verbose]');
    process.exitCode = 2;
    return;
  }

  let reference;
  let shipped;
  try {
    reference = readCapture(referencePath);
    shipped = readCapture(shippedPath);
  } catch (err) {
    // Exit 2, not 1: a run that could not read its inputs must not look like drift.
    console.error('could not read a capture: ' + err.message);
    process.exitCode = 2;
    return;
  }
  const { changed, paired, unpairedRef, unpairedApp } = diffCaptures(reference, shipped, { box, ignore });

  const plural = (n, one, many) => n + ' ' + (n === 1 ? one : many);

  console.log('mock  ' + reference.href);
  console.log('app   ' + shipped.href);
  console.log(plural(reference.elements.length, 'element', 'elements') + ' against ' + plural(shipped.elements.length, 'element', 'elements') + ', ' + plural(paired, 'pair', 'pairs') + '\n');

  if (paired === 0) {
    // Nothing was compared, so "no drift" would be a lie. The usual cause is capturing two
    // different screens, or capturing the app before its async render had put anything up.
    console.error('nothing could be paired — are both captures of the same screen, and was the app finished rendering?');
    process.exitCode = 2;
    return;
  }

  if (changed.length) {
    const total = changed.reduce((n, c) => n + c.diffs.length, 0);
    console.log('DIFFERENT — ' + plural(total, 'property', 'properties') + ' across ' + plural(changed.length, 'element', 'elements'));
    for (const c of changed) {
      console.log('   ' + pairLabel(c.want, c.have));
      for (const d of c.diffs) console.log('      ' + d.prop + ': want ' + d.want + '   got ' + d.have);
    }
    console.log('');
  }

  if (unpairedRef.length || unpairedApp.length) {
    // Not a failure. The two pages are showing different data, so the mock's four invented
    // rows against the app's two real ones leaves elements with nothing to pair against.
    console.log('UNPAIRED — ' + unpairedRef.length + ' in the mock, ' + unpairedApp.length + ' in the app');
    if (verbose) {
      for (const el of unpairedRef) console.log('   mock  ' + label(el));
      for (const el of unpairedApp) console.log('   app   ' + label(el));
    } else console.log('   (--verbose to list)');
    console.log('');
  }

  if (!box) console.log('Box size not compared; --box to include it.');
  if (ignore.length) console.log('Ignored: ' + ignore.join(', '));
  console.log('');

  console.log(changed.length === 0 ? 'No visible drift from the mock.' : plural(changed.length, 'element differs', 'elements differ') + ' from the mock.');
  process.exitCode = changed.length === 0 ? 0 : 1;
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) main();
