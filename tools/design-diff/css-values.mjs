/**
 * Canonicalising a CSS value so two spellings of the same thing compare equal.
 *
 * Both sides of a computed-style capture come out of the same browser, so most values already
 * agree character for character. This exists for the ones that do not: font stacks quoted
 * differently, a colour written two ways, and captures taken from different Chrome builds.
 *
 * Everything here collapses a difference nobody can see on screen. Anything that could change
 * the rendering is left alone, because a false match is far more expensive than a false alarm:
 * a silenced difference ships a wrong screen, a noisy one costs a line of output.
 */

export function normalise(value) {
  let v = String(value)
    .replace(/\s+/g, ' ')
    .replace(/\s*,\s*/g, ',')
    .replace(/"/g, String.fromCharCode(39))
    .trim()
    .toLowerCase();

  // `.55` and `0.55` are the same number. The sign counts as a place a number can start, so
  // `-.01em` normalises the same way `.01em` does.
  v = v.replace(/(^|[\s,(:+-])\.(\d)/g, '$1' + '0.$2');

  // Hex to rgb()/rgba(), which is what a computed style reports. #rgb and #rrggbb both expand.
  v = v.replace(/#([0-9a-f]{3,8})\b/g, (whole, hex) => {
    const expand = (h) =>
      h.length === 3 || h.length === 4 ? h.split('').map((c) => c + c).join('') : h;
    const full = expand(hex);
    if (full.length !== 6 && full.length !== 8) return whole;
    const byte = (i) => parseInt(full.slice(i, i + 2), 16);
    const [r, g, b] = [byte(0), byte(2), byte(4)];
    if (full.length === 6) return 'rgb(' + r + ',' + g + ',' + b + ')';
    const a = Math.round((byte(6) / 255) * 100) / 100;
    return 'rgba(' + r + ',' + g + ',' + b + ',' + a + ')';
  });

  // A zero length is a zero length however it is spelled. Only a zero carrying a unit is
  // rewritten, so `opacity: 0` and `font-weight: 0` are untouched.
  v = v.replace(/(^|[\s,(])0(px|em|rem|%)(?=$|[\s,)])/g, '$1' + '0');

  // A colour that has been through the browser's 8-bit alpha channel cannot carry a finer
  // difference than one 255th: an authored `.045` comes back as `0.043`, both being 11/255.
  // Quantising both sides to that is the precision the capture actually has. A difference of
  // a whole step still differs and is still reported.
  v = v.replace(/(rgba?|hsla?)\(([^()]*)\)/g, (whole, fn, inner) => {
    const parts = inner.split(/[,/]/).map((p) => p.trim());
    const alpha = parts.length === 4 ? Number(parts[3]) : NaN;
    if (!Number.isFinite(alpha) || alpha < 0 || alpha > 1) return whole;
    parts[3] = String(Math.round(alpha * 255) / 255);
    return fn + '(' + parts.join(',') + ')';
  });

  return v;
}

/** Two computed values match when they canonicalise the same. */
export function sameValue(want, have) {
  if (want === have) return true;
  if (want === undefined || have === undefined) return false;
  return normalise(want) === normalise(have);
}
