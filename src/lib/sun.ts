/**
 * Sunrise and sunset from the standard solar-position formulae (Meeus / NOAA). No network,
 * no API key, no guess: arithmetic on a date and a coordinate.
 *
 * A SERVER-SIDE PORT of `public/js/sun.js`, which computes the same thing for the header's
 * daylight line. The duplication is real and is called out here rather than hidden: the two
 * cannot share a file today because `public/` is served to the browser verbatim as `.js`
 * while everything under `src/` is TypeScript stripped by Node, and nothing in this repo
 * builds. The honest fix is to move the arithmetic into one plain-JS module that both sides
 * import; until someone does that, any correction made here must be made there too.
 *
 * Why the server needs it at all: `temperature_min` / `temperature_max` in `core/weather.ts`
 * are over the DAYLIGHT hours only, because a family deciding whether to go out does not care
 * about the 03:00 low. Deciding which forecast rows those are is this calculation.
 *
 * MEASURED ACCURACY, AND THE ~78 SECONDS YOU WILL BE TEMPTED TO FIX. Checked against an
 * independently written NOAA implementation — Julian century, eccentricity, an explicit
 * equation of time, the lot — over 1 825 sunrise/sunset pairs across five latitudes and a
 * full year. At Eningen this form runs a MEAN 79 s LATE, worst 98 s, with sunrise and sunset
 * displaced the SAME way and the resulting day length agreeing to 1.3 s. That signature is
 * not a horizon-angle or a radian bug; it is DeltaT, the offset between Terrestrial Time and
 * UT, which is about 72 s in 2026 and which this formulation folds into its epoch. Applying
 * DeltaT to the reference collapses the disagreement to a 10 s mean / 20 s worst noise floor,
 * which is the proof. The longitude sign convention was checked separately and is right: 15
 * degrees east moves sunrise earlier by exactly 60.0 min.
 *
 * DO NOT "CORRECT" IT HERE ALONE. 78 s costs this app nothing — the daylight window only
 * decides which whole HOURLY forecast rows count, and sunrise or sunset falls within 78 s of
 * an hour boundary on 28 of 730 events a year, each time adding or dropping one row at the
 * dimmest edge of the day. `public/js/sun.js` carries the identical arithmetic and prints the
 * sunset time the family actually reads. Correcting one side and not the other would make the
 * server and the browser disagree about when the sun sets, which is a real bug where 78 s is
 * not. Fix both together or neither.
 */

const RAD = Math.PI / 180;
const DAY_MS = 86_400_000;
const J1970 = 2_440_588;
const J2000 = 2_451_545;
const OBLIQUITY = RAD * 23.4397;

const toDays = (date: Date): number => date.valueOf() / DAY_MS - 0.5 + J1970 - J2000;
const fromJulian = (j: number): Date => new Date((j + 0.5 - J1970) * DAY_MS);

const meanAnomaly = (d: number): number => RAD * (357.5291 + 0.98560028 * d);

function eclipticLongitude(M: number): number {
  const centre = RAD * (1.9148 * Math.sin(M) + 0.02 * Math.sin(2 * M) + 0.0003 * Math.sin(3 * M));
  return M + centre + RAD * 102.9372 + Math.PI;
}

const declination = (L: number): number => Math.asin(Math.sin(OBLIQUITY) * Math.sin(L));

export type SolarEvents = { rise: Date; set: Date };

/**
 * Sunrise and sunset for a date and place, or null above the arctic circle / on a polar day,
 * where the hour angle has no solution.
 *
 * Null is a real answer and callers must handle it. Nothing within an hour of Eningen can
 * reach it, but the function is arithmetic and does not know that, and a caller that assumes
 * a value would fail by inventing a daylight window rather than by throwing.
 */
export function solarEvents(date: Date, lat: number, lon: number): SolarEvents | null {
  const lw = RAD * -lon;
  const phi = RAD * lat;
  const d = toDays(date);

  const n = Math.round(d - 0.0009 - lw / (2 * Math.PI));
  const ds = 0.0009 + lw / (2 * Math.PI) + n;
  const M = meanAnomaly(ds);
  const L = eclipticLongitude(M);
  const dec = declination(L);
  const transit = J2000 + ds + 0.0053 * Math.sin(M) - 0.0069 * Math.sin(2 * L);

  // -0.833° is the standard refraction-and-solar-disc correction for sunrise/sunset.
  const cosH =
    (Math.sin(RAD * -0.833) - Math.sin(phi) * Math.sin(dec)) / (Math.cos(phi) * Math.cos(dec));
  if (cosH < -1 || cosH > 1) return null;

  // An unparseable date reaches here as NaN and comes out the far end as two Invalid Dates,
  // on which `toISOString()` THROWS. Callers are promised null or two real instants, and a
  // header that 500s because a date string was malformed is not an improvement on no header.
  if (!Number.isFinite(transit)) return null;

  const w = Math.acos(cosH);
  const jset =
    J2000 +
    (0.0009 + (w + lw) / (2 * Math.PI) + n) +
    0.0053 * Math.sin(M) -
    0.0069 * Math.sin(2 * L);
  // Sunrise is the mirror of sunset about solar noon.
  return { rise: fromJulian(transit - (jset - transit)), set: fromJulian(jset) };
}
