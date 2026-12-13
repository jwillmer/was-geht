/** Geo and name-identity helpers. No dependencies — everything here is a few lines of maths. */

export const ENINGEN = { lat: 48.4831, lon: 9.2522 } as const;

const EARTH_RADIUS_M = 6_371_008.8;
const toRad = (deg: number): number => (deg * Math.PI) / 180;

/** Great-circle distance in metres. Accurate enough at the scale of a one-hour drive. */
export function haversineM(
  a: { lat: number; lon: number },
  b: { lat: number; lon: number },
): number {
  const dLat = toRad(b.lat - a.lat);
  const dLon = toRad(b.lon - a.lon);
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);
  const h =
    Math.sin(dLat / 2) ** 2 + Math.sin(dLon / 2) ** 2 * Math.cos(lat1) * Math.cos(lat2);
  return 2 * EARTH_RADIUS_M * Math.asin(Math.sqrt(h));
}

const GEOHASH_BASE32 = "0123456789bcdefghjkmnpqrstuvwxyz";

/**
 * Standard geohash. Precision 7 is roughly a 150 x 150 m cell, which is the granularity at
 * which we treat two sightings as "the same place" for exclusion keys (ADR 0004) — coarse
 * enough to survive a re-tagged coordinate, fine enough not to merge neighbours.
 */
export function geohash(lat: number, lon: number, precision = 7): string {
  let latMin = -90;
  let latMax = 90;
  let lonMin = -180;
  let lonMax = 180;
  let hash = "";
  let bits = 0;
  let ch = 0;
  let even = true;

  while (hash.length < precision) {
    if (even) {
      const mid = (lonMin + lonMax) / 2;
      if (lon >= mid) {
        ch = (ch << 1) | 1;
        lonMin = mid;
      } else {
        ch = ch << 1;
        lonMax = mid;
      }
    } else {
      const mid = (latMin + latMax) / 2;
      if (lat >= mid) {
        ch = (ch << 1) | 1;
        latMin = mid;
      } else {
        ch = ch << 1;
        latMax = mid;
      }
    }
    even = !even;
    if (++bits === 5) {
      hash += GEOHASH_BASE32[ch];
      bits = 0;
      ch = 0;
    }
  }
  return hash;
}

/**
 * Casefolds a German place name for fuzzy matching: umlauts expanded the way Germans
 * actually type them, punctuation dropped, whitespace collapsed.
 *
 * "Burgruine Hohenwittlingen"     -> "burgruine hohenwittlingen"
 * "Kalktuff-Lehrpfad (Wiesaztal)" -> "kalktuff lehrpfad wiesaztal"
 */
export function normalizeName(raw: string): string {
  return raw
    .toLowerCase()
    .replaceAll("ä", "ae")
    .replaceAll("ö", "oe")
    .replaceAll("ü", "ue")
    .replaceAll("ß", "ss")
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/** The exclusion key that survives upstream id churn: where it is, plus what it is called. */
export function geohashNameKey(lat: number, lon: number, name: string | null): string {
  return `${geohash(lat, lon)}:${name ? normalizeName(name) : ""}`;
}

/** Drive-time band. Near rings are weighted up, not down — see CONTEXT.md. */
export function proximityRing(driveMinutes: number): 10 | 20 | 40 | 60 {
  if (driveMinutes <= 10) return 10;
  if (driveMinutes <= 20) return 20;
  if (driveMinutes <= 40) return 40;
  return 60;
}

/**
 * A crude bounding box in degrees around a point, used to scope Overpass queries before a
 * real isochrone exists. Deliberately generous: the isochrone filter runs later and is
 * what actually decides membership.
 */
export function bboxAround(
  centre: { lat: number; lon: number },
  radiusKm: number,
): { south: number; west: number; north: number; east: number } {
  const dLat = radiusKm / 111.32;
  const dLon = radiusKm / (111.32 * Math.cos(toRad(centre.lat)));
  return {
    south: centre.lat - dLat,
    west: centre.lon - dLon,
    north: centre.lat + dLat,
    east: centre.lon + dLon,
  };
}

/** Slug for an outing url: "Gönninger Seen" -> "goenninger-seen". */
export function slugify(name: string): string {
  return normalizeName(name).replace(/ /g, "-");
}
