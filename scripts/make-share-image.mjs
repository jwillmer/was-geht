/**
 * Renders public/icons/share.png, the 1200x630 picture a chat or social network shows when
 * somebody shares a link to the app (`og:image` in public/index.html).
 *
 * Drawn from the app's own faces and palette (public/app.css) and the mountain of its icon.
 * Needs Google Chrome on the machine; Playwright drives it.
 *
 *   node scripts/make-share-image.mjs
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const face = (file) =>
  `url(data:font/woff2;base64,${readFileSync(join(root, "public/fonts", file)).toString("base64")})`;

const html = `<!doctype html><meta charset="utf-8"><style>
@font-face { font-family: Bricolage; src: ${face("bricolage-var-latin.woff2")}; font-weight: 200 800; }
@font-face { font-family: Plex; src: ${face("plex-sans-400-latin.woff2")}; }
* { margin: 0; box-sizing: border-box; }
body { width: 1200px; height: 630px; background: #FBF6EC; color: #1D2024; position: relative; overflow: hidden; }
h1 { position: absolute; left: 80px; top: 78px; font: 800 124px/1 Bricolage; letter-spacing: -3px; }
p { position: absolute; left: 84px; top: 226px; width: 800px; font: 400 38px/1.35 Plex; color: #54575B; }
svg { position: absolute; left: 0; bottom: 0; }
</style>
<svg width="1200" height="630" viewBox="0 0 1200 630">
  <circle cx="1010" cy="170" r="62" fill="#F4C542"/>
  <path d="M470 630 L760 400 L880 500 L1010 350 L1200 520 V630 Z" fill="#BE3A13"/>
  <path d="M0 520 C180 440 330 470 520 530 S900 590 1200 500 V630 H0 Z" fill="#39705A"/>
  <path d="M0 590 C260 540 520 570 760 596 S1080 610 1200 580 V630 H0 Z" fill="#2B5646"/>
  <g fill="#2B5646"><path d="M150 520 l34 -92 34 92z"/><path d="M204 528 l28 -74 28 74z"/><path d="M96 528 l26 -66 26 66z"/></g>
</svg>
<h1>Wohin heute?</h1>
<p>Waldspielplätze, Ruinen, Höhlen und Schluchten für Familien rund um Reutlingen</p>`;

const browser = await chromium.launch({ channel: "chrome" });
try {
  const page = await browser.newPage({ viewport: { width: 1200, height: 630 } });
  await page.setContent(html);
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: join(root, "public/icons/share.png") });
} finally {
  await browser.close();
}
