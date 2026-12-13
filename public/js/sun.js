/**
 * Sunset and daylight left, computed locally from the standard solar-position formulae
 * (Meeus / NOAA). No network, no API key, no guess: this is arithmetic on the date and the
 * coordinates, which is why it is allowed to appear next to data the pipeline refuses to
 * invent.
 *
 * Weather is deliberately absent. We have no weather source, and a plausible-looking
 * "trocken bis 15 Uhr" would be exactly the kind of confident fiction ADR 0002 forbids.
 */

const RAD = Math.PI / 180;
const DAY_MS = 86400000;
const J1970 = 2440588;
const J2000 = 2451545;
const OBLIQUITY = RAD * 23.4397;

const toDays = (date) => date.valueOf() / DAY_MS - 0.5 + J1970 - J2000;
const fromJulian = (j) => new Date((j + 0.5 - J1970) * DAY_MS);

const meanAnomaly = (d) => RAD * (357.5291 + 0.98560028 * d);

function eclipticLongitude(M) {
  const centre = RAD * (1.9148 * Math.sin(M) + 0.02 * Math.sin(2 * M) + 0.0003 * Math.sin(3 * M));
  return M + centre + RAD * 102.9372 + Math.PI;
}

const declination = (L) => Math.asin(Math.sin(OBLIQUITY) * Math.sin(L));

/**
 * Sunrise and sunset for a date and place, or null above the arctic circle / on a polar day,
 * where the hour angle has no solution.
 */
export function solarEvents(date, lat, lon) {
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
  const cosH = (Math.sin(RAD * -0.833) - Math.sin(phi) * Math.sin(dec)) / (Math.cos(phi) * Math.cos(dec));
  if (cosH < -1 || cosH > 1) return null;

  const w = Math.acos(cosH);
  const jset = J2000 + (0.0009 + (w + lw) / (2 * Math.PI) + n) + 0.0053 * Math.sin(M) - 0.0069 * Math.sin(2 * L);
  // Sunrise is the mirror of sunset about solar noon.
  return { rise: fromJulian(transit - (jset - transit)), set: fromJulian(jset) };
}

const HHMM = new Intl.DateTimeFormat("de-DE", { hour: "2-digit", minute: "2-digit" });

/**
 * "hell bis 20:12 · noch 5 h 20" — or, outside daylight, the plain truth.
 *
 * Both ends matter: before sunrise the sunset is still hours away, and reporting that as
 * daylight left would tell a family staring into the dark that it is light out.
 */
export function daylightLine(lat, lon, now = new Date()) {
  const events = solarEvents(now, lat, lon);
  if (!events) return null;
  if (now < events.rise) return `dunkel bis ${HHMM.format(events.rise)}`;

  const left = events.set.getTime() - now.getTime();
  if (left <= 0) return `dunkel seit ${HHMM.format(events.set)}`;
  const h = Math.floor(left / 3600000);
  const m = Math.floor((left % 3600000) / 60000);
  return `hell bis ${HHMM.format(events.set)} · noch ${h} h ${String(m).padStart(2, "0")}`;
}
