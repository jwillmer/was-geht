import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";

/**
 * The tab bar must never leave the screen. Nothing else in here.
 *
 * It was reported gone on a phone — a 1px border above the system navigation bar and no way to
 * change surface. This suite is what a layout claim has to be checked with, because a layout
 * fact needs a browser doing layout, and it has already earned its keep by KILLING THE FIRST
 * DIAGNOSIS: the theory was that `.view` lacked `min-height: 0` and so pushed `.tabs` out of
 * `#app`. Removing the fix left every case here green, and the probe said why — a flex item
 * whose `overflow` is not `visible` already has an automatic minimum size of zero, so `.view`
 * was always free to shrink. At 360x640 it measures clientHeight 461 against scrollHeight 493:
 * it scrolls, and the bar sits at 575.1…640 in a 640px viewport. That cause is ruled out.
 *
 * WHAT IS ASSERTED, and why each one:
 *   - the bar is on screen — `bottom <= innerHeight`, which is the reported failure;
 *   - the bar is whole — `top >= 0` and a real height, so "visible" cannot mean a 2px sliver;
 *   - every button is reachable — the point of the bar is tapping it, not seeing it;
 *   - THE SHELL ITSELF DOES NOT SCROLL — `#app` and the document scroll by 0. If the shell can
 *     scroll, the bar can be scrolled away.
 *
 * The overflow has to be real for any of that to mean anything, so the cases include viewports
 * short enough that the deck cannot fit (`--deck-h` has a 220px floor, so it stops shrinking and
 * something has to give) and the Stapel route, whose header carries a "← Startseite" row that the
 * `--deck-h` chrome budget does not count.
 *
 * WHAT THIS CANNOT SEE, and it is the open half of the bug. Every case here is a desktop
 * Chromium viewport, where `env(safe-area-inset-*)` is zero and there are no system bars. The
 * app ships `viewport-fit=cover` with `display: standalone`, which on Android puts the viewport
 * BEHIND the navigation bar — so `100dvh` can be taller than the usable area while nothing in
 * CSS reports the difference. Playwright cannot emulate that, and no assertion below would fail
 * if it happened. Do not read a green run here as the phone being fixed.
 *
 * It runs against the real corpus, on a COPY: `data/was-geht.db` is 400 MB of measured work and
 * a test process is not allowed near it. If the copy or the browser is missing the suite skips
 * rather than fails — `pnpm test` on a machine that never ran `playwright install` stays green,
 * because this is not the test that guards the pipeline.
 */
const PORT = 8793;
const BASE = `http://127.0.0.1:${PORT}`;
const DB_SOURCE = "data/was-geht.db";
const WORK = join(tmpdir(), "was-geht-layout-test");
const DB = join(WORK, "ui.db");

/** Phones first, and the two that matter are the short ones. */
const VIEWPORTS = [
  { name: "Pixel-ish, the reported phone", width: 412, height: 915 },
  { name: "small Android", width: 360, height: 640 },
  { name: "iPhone SE", width: 320, height: 568 },
  { name: "phone in landscape", width: 740, height: 360 },
  { name: "absurdly short — the deck cannot fit at all", width: 360, height: 420 },
  { name: "tablet", width: 820, height: 1180 },
  { name: "desktop", width: 1440, height: 900 },
];

/** Every surface that has a tab bar. `ort` and `termin` deliberately do not — see below. */
const ROUTES = ["#/stapel", "#/heute", "#/termine", "#/listen", "#/umkreis/karte", "#/umkreis/liste", "#/einstellen"];

type Geometry = {
  hidden: boolean;
  top: number;
  bottom: number;
  height: number;
  innerHeight: number;
  appScroll: number;
  docScroll: number;
  buttons: Array<{ label: string; top: number; bottom: number }>;
};

const readBar = () => {
  const el = document.getElementById("tabs");
  if (el === null) throw new Error("#tabs is not in the document");
  const app = document.getElementById("app");
  if (app === null) throw new Error("#app is not in the document");
  const r = el.getBoundingClientRect();
  return {
    hidden: el.hidden,
    top: r.top,
    bottom: r.bottom,
    height: r.height,
    innerHeight: window.innerHeight,
    appScroll: app.scrollHeight - app.clientHeight,
    docScroll: document.documentElement.scrollHeight - document.documentElement.clientHeight,
    buttons: [...el.querySelectorAll("button")].map((b) => {
      const br = b.getBoundingClientRect();
      return { label: b.textContent ?? "", top: br.top, bottom: br.bottom };
    }),
  };
};

/**
 * Sub-pixel is not a bug. A 1px allowance covers a fractional device pixel ratio rounding the
 * bar's bottom edge onto innerHeight; the failure this guards against was 65px of missing bar.
 */
const EPS = 1;

function assertBarIsUsable(g: Geometry, where: string): void {
  assert.equal(g.hidden, false, `${where}: the tab bar is hidden`);
  assert.ok(g.height > 40, `${where}: the tab bar is ${g.height}px tall — that is not a bar`);
  assert.ok(
    g.bottom <= g.innerHeight + EPS,
    `${where}: the bar's bottom edge is at ${g.bottom.toFixed(1)}px in a ${g.innerHeight}px viewport — ` +
      `${(g.bottom - g.innerHeight).toFixed(1)}px of it is off the screen`,
  );
  assert.ok(g.top >= -EPS, `${where}: the bar's top edge is at ${g.top.toFixed(1)}px, above the viewport`);

  assert.equal(g.buttons.length, 4, `${where}: expected four tab buttons, found ${g.buttons.length}`);
  for (const b of g.buttons) {
    assert.ok(
      b.bottom <= g.innerHeight + EPS && b.top >= -EPS,
      `${where}: the "${b.label}" button is not on screen (${b.top.toFixed(1)}…${b.bottom.toFixed(1)})`,
    );
  }

  // The structural claim. A shell that can scroll is a bar that can be scrolled away.
  assert.ok(g.appScroll <= EPS, `${where}: #app scrolls by ${g.appScroll}px — the shell is taller than the viewport`);
  assert.ok(g.docScroll <= EPS, `${where}: the document scrolls by ${g.docScroll}px`);
}

// ── the suite ─────────────────────────────────────────────────────────────────────

const browsersInstalled = (): boolean => {
  const root = process.env["PLAYWRIGHT_BROWSERS_PATH"]
    ?? join(process.env["LOCALAPPDATA"] ?? join(process.env["HOME"] ?? "", ".cache"), "ms-playwright");
  try {
    return existsSync(root);
  } catch {
    return false;
  }
};

const why = !existsSync(DB_SOURCE)
  ? `${DB_SOURCE} is not here — nothing to render`
  : !browsersInstalled()
    ? "no Playwright browser installed (pnpm exec playwright install chromium)"
    : null;

describe("the tab bar stays on the screen", { skip: why ?? false, concurrency: false }, () => {
  let api: ChildProcess;
  // Typed loosely on purpose: importing Playwright's types at module scope would make the whole
  // file fail to load on a machine that has the package but not the browser, which is the case
  // this suite skips for.
  let browser: { newContext: (o: unknown) => Promise<unknown>; close: () => Promise<void> };

  before(async () => {
    mkdirSync(WORK, { recursive: true });
    copyFileSync(DB_SOURCE, DB);

    api = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "src/api/server.ts"], {
      env: {
        ...process.env,
        PORT: String(PORT),
        WASGEHT_DB: DB,
        // The real renditions, read-only. Layout depends on whether an image loads at all.
        WASGEHT_MEDIA: "data/media",
        WASGEHT_AUTH: "off",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("the api did not start within 30s")), 30_000);
      api.stdout?.on("data", (chunk: Buffer) => {
        if (chunk.toString().includes("was-geht api on")) {
          clearTimeout(timer);
          resolve();
        }
      });
      api.on("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`the api exited with ${code} before it was listening`));
      });
    });

    const { chromium } = await import("playwright");
    browser = await chromium.launch() as never;
  });

  after(async () => {
    await browser?.close();
    api?.kill();
  });

  /** A page that believes the setup is done, so `#/stapel` renders a deck instead of redirecting. */
  const open = async (width: number, height: number, route: string): Promise<[unknown, () => Promise<Geometry>]> => {
    const ctx = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1 }) as {
      newPage: () => Promise<never>;
      close: () => Promise<void>;
    };
    const page = await ctx.newPage() as {
      addInitScript: (f: () => void) => Promise<void>;
      goto: (u: string, o?: unknown) => Promise<unknown>;
      waitForFunction: (f: () => boolean, a?: unknown, o?: unknown) => Promise<unknown>;
      evaluate: <T>(f: () => T) => Promise<T>;
      setViewportSize: (s: { width: number; height: number }) => Promise<void>;
      close: () => Promise<void>;
    };

    await page.addInitScript(() => {
      localStorage.setItem("wg.setup.v1", JSON.stringify({ started: true }));
    });
    await page.goto(`${BASE}/${route}`, { waitUntil: "networkidle" });
    // Four buttons is the app saying it has drawn the bar; anything before that is the shell.
    await page.waitForFunction(() => document.querySelectorAll("#tabs button").length === 4, undefined, {
      timeout: 20_000,
    });

    return [page, () => page.evaluate(readBar)];
  };

  for (const vp of VIEWPORTS) {
    for (const route of ROUTES) {
      it(`${route} at ${vp.width}x${vp.height} (${vp.name})`, async () => {
        const [page, geometry] = await open(vp.width, vp.height, route);
        const p = page as { close: () => Promise<void>; evaluate: <T>(f: () => T) => Promise<T> };
        try {
          assertBarIsUsable(await geometry(), `${route} @ ${vp.width}x${vp.height}`);

          // Scrolling the view to the end is the gesture that was reported. The bar must not move.
          const before = await geometry();
          await p.evaluate(() => {
            const v = document.querySelector(".view");
            if (v !== null) v.scrollTop = v.scrollHeight;
          });
          const after = await geometry();
          assert.ok(
            Math.abs(after.top - before.top) <= EPS,
            `${route} @ ${vp.width}x${vp.height}: the bar moved ${(after.top - before.top).toFixed(1)}px when the ` +
              "view was scrolled to the bottom — it is riding the content instead of the shell",
          );
          assertBarIsUsable(after, `${route} @ ${vp.width}x${vp.height}, scrolled to the end`);
        } finally {
          await p.close();
        }
      });
    }
  }

  /**
   * The viewport shrinking under a laid-out page — an Android URL bar sliding back in, a desktop
   * window dragged shorter. `100dvh` re-resolves and every budget derived from it moves with it,
   * so this is the moment a shell that only fits at first paint stops fitting.
   */
  it("survives the viewport shrinking after the page has rendered", async () => {
    const [page, geometry] = await open(412, 915, "#/stapel");
    const p = page as { close: () => Promise<void>; setViewportSize: (s: { width: number; height: number }) => Promise<void> };
    try {
      assertBarIsUsable(await geometry(), "stapel before the shrink");
      for (const height of [780, 640, 500, 420]) {
        await p.setViewportSize({ width: 412, height });
        assertBarIsUsable(await geometry(), `stapel after shrinking to 412x${height}`);
      }
    } finally {
      await p.close();
    }
  });

  /**
   * The one place the bar is supposed to be gone. `app.js` hides it on `ort` and `termin` so a
   * detail sheet gets the whole screen — asserting that here stops a future "make it always
   * visible" fix from quietly changing a deliberate decision.
   */
  it("is deliberately absent on a detail sheet", async () => {
    const res = await fetch(`${BASE}/api/outings?limit=1`);
    const body = await res.json() as { items?: Array<{ slug?: string; id?: number }> };
    const first = body.items?.[0];
    assert.ok(first !== undefined, "the corpus returned no outing to open");

    const [page, geometry] = await open(412, 915, "#/stapel");
    const p = page as {
      close: () => Promise<void>;
      goto: (u: string, o?: unknown) => Promise<unknown>;
      waitForFunction: (f: () => boolean, a?: unknown, o?: unknown) => Promise<unknown>;
    };
    try {
      await p.goto(`${BASE}/#/ort/${first.slug ?? first.id}`, { waitUntil: "networkidle" });
      await p.waitForFunction(() => document.getElementById("tabs")?.hidden === true, undefined, { timeout: 20_000 });
      const g = await geometry();
      assert.equal(g.hidden, true, "the tab bar is showing on a detail sheet, where it is meant to be hidden");
    } finally {
      await p.close();
    }
  });
});
