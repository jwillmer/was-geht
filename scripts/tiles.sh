#!/usr/bin/env bash
# Cuts the map tiles the app serves out of a Protomaps planet build.
#
# The map used to load raster tiles from tile.openstreetmap.org. Its usage policy forbids that
# for an app like this one, and docs/design-brief.md had already settled the replacement:
# MapLibre with self-hosted tiles. This script makes the "self-hosted" half — one PMTiles file,
# vector tiles for the region the corpus covers, which `src/api/tiles.ts` serves from
# `/tiles/region.pmtiles` with HTTP range requests.
#
# `pmtiles extract` reads only the byte ranges of the planet file that fall inside the box, so
# the whole planet (well over 100 GB) is never downloaded. Expect a few hundred MB at zoom 15.
#
# The `pmtiles` program is NOT fetched by this script. Install it yourself from
# https://github.com/protomaps/go-pmtiles/releases and put it on PATH.
#
# Usage:
#   scripts/tiles.sh                         # box = every published place, plus ~10 km
#   scripts/tiles.sh --bbox=8.9,48.2,9.6,48.7  # min_lon,min_lat,max_lon,max_lat (pmtiles order)
#   scripts/tiles.sh --source=https://build.protomaps.com/20261201.pmtiles
#   scripts/tiles.sh --maxzoom=14
#
# Environment:
#   WASGEHT_DB         database the default box is read from (default: data/was-geht.db)
#   WASGEHT_TILES_DIR  where the file is written           (default: <dir of WASGEHT_DB>/tiles)
#
# Refresh about monthly. Protomaps keeps daily builds for a week only, so the default source
# is found by asking for today's build and stepping back a day at a time.
set -euo pipefail

# Relative paths in the environment mean what they meant where the script was started, as they
# do for the server; only then does the script move to the repository for its defaults.
[[ -n "${WASGEHT_DB:-}" ]] && WASGEHT_DB="$(realpath -m -- "$WASGEHT_DB")"
[[ -n "${WASGEHT_TILES_DIR:-}" ]] && WASGEHT_TILES_DIR="$(realpath -m -- "$WASGEHT_TILES_DIR")"
cd "$(dirname "$0")/.."

MARGIN_KM=10
MAXZOOM=15
BBOX=""
SOURCE=""

for arg in "$@"; do
  case "$arg" in
    --bbox=*) BBOX="${arg#--bbox=}" ;;
    --source=*) SOURCE="${arg#--source=}" ;;
    --maxzoom=*) MAXZOOM="${arg#--maxzoom=}" ;;
    -h|--help) sed -n '2,27p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown argument: $arg (see --help)" >&2; exit 2 ;;
  esac
done

if ! command -v pmtiles >/dev/null 2>&1; then
  cat >&2 <<'EOF'
pmtiles is not installed.

Download the archive for this machine from the official release page,
  https://github.com/protomaps/go-pmtiles/releases
unpack it, and put the `pmtiles` binary on PATH (for example ~/.local/bin). Then run this again.
EOF
  exit 1
fi

DB="${WASGEHT_DB:-data/was-geht.db}"
OUT_DIR="${WASGEHT_TILES_DIR:-$(dirname "$DB")/tiles}"
OUT="$OUT_DIR/region.pmtiles"

if [[ -z "$BBOX" ]]; then
  if [[ ! -f "$DB" ]]; then
    echo "no database at $DB: set WASGEHT_DB, or pass --bbox=min_lon,min_lat,max_lon,max_lat" >&2
    exit 1
  fi
  # A degree of latitude is ~111 km everywhere; a degree of longitude shrinks with cos(latitude),
  # taken at the edge farthest from the equator, where it is shortest, so the margin is never
  # less than asked for.
  BBOX="$(node --disable-warning=ExperimentalWarning -e '
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(process.argv[1], { readOnly: true });
    const r = db.prepare(
      "SELECT min(lat) AS s, max(lat) AS n, min(lon) AS w, max(lon) AS e, count(*) AS c " +
      "FROM outing WHERE status = \x27published\x27 AND lat IS NOT NULL AND lon IS NOT NULL",
    ).get();
    if (!r.c) { console.error("no published place with coordinates in " + process.argv[1]); process.exit(1); }
    const km = Number(process.argv[2]);
    const dLat = km / 111.32;
    const dLon = km / (111.32 * Math.cos((Math.max(Math.abs(r.s), Math.abs(r.n)) * Math.PI) / 180));
    const f = (x) => x.toFixed(4);
    console.log([f(r.w - dLon), f(r.s - dLat), f(r.e + dLon), f(r.n + dLat)].join(","));
  ' "$DB" "$MARGIN_KM")"
fi

if ! [[ "$BBOX" =~ ^-?[0-9.]+,-?[0-9.]+,-?[0-9.]+,-?[0-9.]+$ ]]; then
  echo "bad --bbox '$BBOX': expected min_lon,min_lat,max_lon,max_lat" >&2
  exit 2
fi

if [[ -z "$SOURCE" ]]; then
  for days in 0 1 2 3 4 5 6 7; do
    candidate="https://build.protomaps.com/$(date -u -d "-$days day" +%Y%m%d).pmtiles"
    if curl -sfIL --max-time 20 "$candidate" >/dev/null; then
      SOURCE="$candidate"
      break
    fi
  done
  if [[ -z "$SOURCE" ]]; then
    echo "no Protomaps build found for the last 8 days: pick one at https://maps.protomaps.com/builds and pass --source=" >&2
    exit 1
  fi
fi

mkdir -p "$OUT_DIR"
# Written next to the target and moved into place, so the server never serves half a file and a
# failed run leaves the previous one standing.
TMP="$(mktemp "$OUT_DIR/.region.XXXXXX.pmtiles")"
trap 'rm -f "$TMP"' EXIT

echo "source:  $SOURCE"
echo "bbox:    $BBOX (min_lon,min_lat,max_lon,max_lat)"
echo "maxzoom: $MAXZOOM"
echo "target:  $OUT"

pmtiles extract "$SOURCE" "$TMP" --bbox="$BBOX" --maxzoom="$MAXZOOM"
chmod 644 "$TMP"
mv -f "$TMP" "$OUT"
trap - EXIT

echo "done: $(du -h "$OUT" | cut -f1) at $OUT"
