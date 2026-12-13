#!/usr/bin/env bash
# Fetches the label fonts and the icon sheet the map style needs, next to the map tiles.
#
# MapLibre draws text from signed-distance glyphs, one small .pbf per 256 code points, not from a
# web font, and the Protomaps style names three Noto Sans faces and one icon sheet. Protomaps
# publishes them in https://github.com/protomaps/basemaps-assets; loading them from
# protomaps.github.io at run time would tell a third party every time the map opens, so this
# script copies them onto our own disk once and `src/api/tiles.ts` serves them from
# `/tiles/fonts/…` and `/tiles/sprites/…`.
#
# Licences: the fonts are Noto Sans under the SIL Open Font License 1.1, the sprites are derived
# from the MIT-licensed tangrams/icons. The fonts' OFL.txt is copied with them.
#
# Without these files the map still works: it draws the base map without place names and road
# labels, and the app's own pins are unaffected.
#
# Usage:
#   scripts/map-assets.sh                # the repository's main branch
#   scripts/map-assets.sh --ref=<commit> # a specific commit or tag of basemaps-assets
#
# Environment:
#   WASGEHT_DB         locates the default directory (default: data/was-geht.db)
#   WASGEHT_TILES_DIR  where fonts/ and sprites/ go   (default: <dir of WASGEHT_DB>/tiles)
#
# Needs curl and tar. Run once; again only when the style's fonts or icons change (a major
# version of @protomaps/basemaps).
set -euo pipefail

[[ -n "${WASGEHT_DB:-}" ]] && WASGEHT_DB="$(realpath -m -- "$WASGEHT_DB")"
[[ -n "${WASGEHT_TILES_DIR:-}" ]] && WASGEHT_TILES_DIR="$(realpath -m -- "$WASGEHT_TILES_DIR")"
cd "$(dirname "$0")/.."

REF="main"
for arg in "$@"; do
  case "$arg" in
    --ref=*) REF="${arg#--ref=}" ;;
    -h|--help) sed -n '2,26p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown argument: $arg (see --help)" >&2; exit 2 ;;
  esac
done

if ! [[ "$REF" =~ ^[A-Za-z0-9._/-]+$ ]]; then
  echo "bad --ref '$REF'" >&2
  exit 2
fi

DB="${WASGEHT_DB:-data/was-geht.db}"
OUT_DIR="${WASGEHT_TILES_DIR:-$(dirname "$DB")/tiles}"
mkdir -p "$OUT_DIR"

# Unpacked next to the target and moved into place, so a failed run leaves the previous set.
WORK="$(mktemp -d "$OUT_DIR/.map-assets.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT

URL="https://codeload.github.com/protomaps/basemaps-assets/tar.gz/$REF"
echo "source: $URL"
echo "target: $OUT_DIR/fonts, $OUT_DIR/sprites"

# Only what the light style reads: three faces, the fonts' licence and the v4 light sheet.
# A failed download is caught by the check below, not here: tar also fails on a pattern that
# matches nothing.
curl -sfL --max-time 300 "$URL" | tar -xz -C "$WORK" --strip-components=1 --wildcards \
  '*/fonts/Noto Sans Regular/*' \
  '*/fonts/Noto Sans Medium/*' \
  '*/fonts/Noto Sans Italic/*' \
  '*/fonts/OFL.txt' \
  '*/sprites/v4/light*' 2>/dev/null || true

for need in "fonts/Noto Sans Regular/0-255.pbf" "fonts/Noto Sans Medium/0-255.pbf" \
  "fonts/Noto Sans Italic/0-255.pbf" "sprites/v4/light.json" "sprites/v4/light.png"; do
  if [[ ! -f "$WORK/$need" ]]; then
    echo "download incomplete: $need missing (check --ref and the network)" >&2
    exit 1
  fi
done

chmod -R a+rX "$WORK"
for part in fonts sprites; do
  rm -rf "$OUT_DIR/.$part.old"
  [[ -e "$OUT_DIR/$part" ]] && mv "$OUT_DIR/$part" "$OUT_DIR/.$part.old"
  mv "$WORK/$part" "$OUT_DIR/$part"
  rm -rf "$OUT_DIR/.$part.old"
done

echo "done: $(du -sh "$OUT_DIR/fonts" | cut -f1) fonts, $(du -sh "$OUT_DIR/sprites" | cut -f1) sprites"
