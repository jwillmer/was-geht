/**
 * Generates the PWA icons from the same glyph as the favicon in index.html.
 *
 * A home-screen icon has to be a real raster file — a manifest cannot point at the inline SVG
 * data URI index.html uses for its favicon, and Chrome wants 192 and 512 px PNGs before it
 * will offer to install anything. Rather than commit four binaries nobody can regenerate,
 * this script draws them, so the icons have the same provenance as every other asset here and
 * a colour change is one edit rather than a trip through an image editor.
 *
 * No dependencies: `node:zlib` is the only thing a PNG encoder actually needs.
 *
 *   node scripts/make-icons.mjs
 */
import { deflateSync } from "node:zlib";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const publicDir = join(dirname(fileURLToPath(import.meta.url)), "../public/icons");

// The favicon's palette, and index.html is the authority on both.
const RED = [0xbe, 0x3a, 0x13];
const CREAM = [0xff, 0xf8, 0xf4];

/** The mountain from the favicon path, in the same 32x32 user space. */
const MOUNTAIN = [
  [6, 23],
  [13, 11],
  [19, 18],
  [23, 13],
  [27, 23],
];

const crcTable = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buf) {
  let c = -1;
  for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}

/** RGBA pixels to a PNG. Filter byte 0 on every scanline; these images are tiny. */
function encodePng(width, height, rgba) {
  const raw = Buffer.alloc(height * (width * 4 + 1));
  for (let y = 0; y < height; y++) {
    raw[y * (width * 4 + 1)] = 0;
    rgba.copy(raw, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // colour type: RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

const insidePolygon = (points, x, y) => {
  let inside = false;
  for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
    const [xi, yi] = points[i];
    const [xj, yj] = points[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
};

/**
 * Draws one icon.
 *
 * `fit` places the glyph inside the maskable safe zone (see below); `radius` is 0 for a
 * maskable icon, since there the platform supplies the shape and the background is full
 * bleed. `transparent` produces the monochrome badge instead of the coloured tile.
 *
 * Supersampled 4x and averaged, which is the whole of the anti-aliasing: at 192 px a hard
 * edge on a diagonal mountain is visible, and this is three lines rather than a library.
 */
function draw(size, { fit = 0, radius = 0.22, transparent = false } = {}) {
  const rgba = Buffer.alloc(size * size * 4);
  const ss = 4;
  const r = radius * size;

  // Two ways to place the glyph.
  //
  //   fit = 0: the favicon's own layout, glyph drawn in 32-unit space on a 32-unit canvas.
  //     Used for the rounded-rect icons so they are the favicon at a larger size, exactly.
  //   fit > 0: scale the mountain's BOUNDING BOX to that fraction of the canvas and centre
  //     it. A maskable icon may be cropped to a circle, and centring the 32-unit space
  //     instead would centre a lot of empty sky above the peaks — the glyph would sit low
  //     and small in the circle. Fitting the box is what makes it look deliberate.
  const xs = MOUNTAIN.map((p) => p[0]);
  const ys = MOUNTAIN.map((p) => p[1]);
  const box = {
    x0: Math.min(...xs),
    x1: Math.max(...xs),
    y0: Math.min(...ys),
    y1: Math.max(...ys),
  };
  const boxW = box.x1 - box.x0;
  const boxH = box.y1 - box.y0;
  const scale = fit > 0 ? (size * fit) / Math.max(boxW, boxH) : size / 32;
  const originX = fit > 0 ? size / 2 - ((box.x0 + box.x1) / 2) * scale : 0;
  const originY = fit > 0 ? size / 2 - ((box.y0 + box.y1) / 2) * scale : 0;

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let bg = 0;
      let fg = 0;
      for (let sy = 0; sy < ss; sy++) {
        for (let sx = 0; sx < ss; sx++) {
          const px = x + (sx + 0.5) / ss;
          const py = y + (sy + 0.5) / ss;

          // Rounded-rect background: outside the corner arcs is outside the icon.
          const cx = Math.min(Math.max(px, r), size - r);
          const cy = Math.min(Math.max(py, r), size - r);
          if (radius > 0 && Math.hypot(px - cx, py - cy) > r) continue;
          bg++;

          // The mountain, in whichever placement was chosen above.
          const gx = (px - originX) / scale;
          const gy = (py - originY) / scale;
          if (insidePolygon(MOUNTAIN, gx, gy)) fg++;
        }
      }
      const total = ss * ss;
      const i = (y * size + x) * 4;
      const alpha = bg / total;
      const mix = fg / total;

      if (transparent) {
        // A notification badge is a silhouette: Android recolours it and keeps only alpha.
        rgba[i] = 0xff;
        rgba[i + 1] = 0xff;
        rgba[i + 2] = 0xff;
        rgba[i + 3] = Math.round(255 * mix);
      } else {
        for (let c = 0; c < 3; c++) {
          rgba[i + c] = Math.round(RED[c] * (1 - mix) + CREAM[c] * mix);
        }
        rgba[i + 3] = Math.round(255 * alpha);
      }
    }
  }
  return encodePng(size, size, rgba);
}

const icons = [
  ["icon-192.png", draw(192)],
  ["icon-512.png", draw(512)],
  // Full bleed, glyph fitted to the middle 55%: whatever shape Android crops to, the
  // mountain is centred in it and survives.
  ["icon-maskable-512.png", draw(512, { fit: 0.55, radius: 0 })],
  // Monochrome silhouette, for the little icon in the Android status bar.
  ["badge-96.png", draw(96, { fit: 0.8, transparent: true, radius: 0 })],
];

for (const [name, png] of icons) {
  writeFileSync(join(publicDir, name), png);
  console.log(`${name}  ${png.length} bytes`);
}
