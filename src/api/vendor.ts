import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The map's three libraries, served from `node_modules` at `/vendor/<name>`.
 *
 * The map used to load Leaflet from unpkg.com, which told a CDN every time the family opened it.
 * These are the libraries' own browser builds, named one by one rather than opening
 * `node_modules` as a directory: the static route must never hand out whatever happens to be
 * installed. They come from the same lockfile as everything else, so `pnpm install --prod` in the
 * Dockerfile already puts them in the image and there is no copy step to forget.
 *
 * MapLibre's module loads its worker from `./maplibre-gl-worker.mjs` next to its own URL, so the
 * two must keep their file names and share a directory here.
 */
const NODE_MODULES = resolve(fileURLToPath(import.meta.url), "../../../node_modules");

const FILES: [url: string, file: string][] = [
  ["/vendor/maplibre-gl.mjs", "maplibre-gl/dist/maplibre-gl.mjs"],
  ["/vendor/maplibre-gl-worker.mjs", "maplibre-gl/dist/maplibre-gl-worker.mjs"],
  ["/vendor/maplibre-gl.css", "maplibre-gl/dist/maplibre-gl.css"],
  // The IIFE build: the ES module one imports `fflate` by bare name, which a browser cannot resolve.
  ["/vendor/pmtiles.js", "pmtiles/dist/pmtiles.js"],
  ["/vendor/basemaps.mjs", "@protomaps/basemaps/dist/esm/index.js"],
];

export const VENDOR_FILES: ReadonlyMap<string, string> = new Map(
  FILES.map(([url, file]) => [url, join(NODE_MODULES, file)]),
);
