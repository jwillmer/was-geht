import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * A real browser, driven over the DevTools protocol, with no dependency to install.
 *
 * Some pages do not exist until JavaScript has run. Google Maps is the case that forced
 * this: fetching a place URL with `curl` returns 210 kB of HTML containing zero photograph
 * links, because the photographs are attached by script after the page loads. There is no
 * parsing trick that recovers them — the data is not in the document.
 *
 * Puppeteer and Playwright both solve this and both are large dependencies for a project
 * that has four. They are also unnecessary: Chrome speaks the DevTools protocol over a
 * WebSocket, Node 24 has a WebSocket, and the three commands we need — navigate, evaluate,
 * wait — are a few lines each. What follows is the part of Puppeteer this project uses.
 *
 * WHAT THIS IS NOT. Nothing here defeats a defence. It runs Chrome, in its own profile,
 * asks for a public page, waits for it to finish, and reads what a person sitting in front
 * of that screen would see. The consent dialog is answered by clicking the button the page
 * puts there for that purpose, not by forging the cookie it sets. If a site ever answers
 * with a captcha or a block, that is a no, and the caller is expected to stop rather than
 * to work around it.
 */

/**
 * Where Chrome is on this machine.
 *
 * Windows first because that is where this runs; the Linux paths are here so the container
 * could use a stage too if Chrome is ever installed in it. `CHROME_PATH` overrides
 * everything, which is also how a different machine would point at its own binary.
 */
const CANDIDATES = [
  process.env.CHROME_PATH,
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
].filter((p): p is string => Boolean(p));

export function findChrome(): string | null {
  return CANDIDATES.find((p) => existsSync(p)) ?? null;
}

/** Thrown when there is no browser to drive, so a stage can say so instead of hanging. */
export class NoBrowserError extends Error {
  constructor() {
    super(
      "Chrome was not found. Install it, or set CHROME_PATH to the executable. " +
        "This stage cannot run without a browser: the pages it reads are built by script.",
    );
    this.name = "NoBrowserError";
  }
}

export type Page = {
  /**
   * Navigate and wait for the new document to be in place. Throws on timeout rather than
   * returning — see the implementation for why silently leaving the old page live is the
   * dangerous outcome.
   */
  goto(url: string, timeoutMs?: number): Promise<void>;
  /** Run an expression in the page and return its value. An exception comes back as null. */
  evaluate<T>(expression: string): Promise<T | null>;
  /**
   * Poll `expression` until it returns something truthy or non-empty, or time out.
   *
   * Maps attaches its photographs about a second after load, but "about" is doing work in
   * that sentence: a fixed sleep is either slower than every page or shorter than some of
   * them. Polling costs one cheap evaluate per interval and is right in both directions.
   */
  waitFor<T>(expression: string, timeoutMs?: number): Promise<T | null>;
};

/**
 * Run `fn` against a fresh page, then close everything.
 *
 * The browser is launched once per call, not once per page: starting Chrome costs about a
 * second, and a stage that visits two hundred places would otherwise spend three minutes
 * doing nothing else. `profileDir` exists for the same reason at a longer timescale — the
 * consent cookie lives in the profile directory, so reusing one across runs means the
 * consent dialog is answered once rather than on every navigation.
 */
export async function withChrome<T>(
  fn: (page: Page) => Promise<T>,
  opts: { profileDir?: string; headless?: boolean; args?: string[] } = {},
): Promise<T> {
  const bin = findChrome();
  if (!bin) throw new NoBrowserError();

  const ephemeral = !opts.profileDir;
  const profile = opts.profileDir ?? (await mkdtemp(join(tmpdir(), "was-geht-chrome-")));
  // See `activePort`: a killed run leaves this behind, and reading a dead one is worse than
  // waiting for the real one.
  await rm(join(profile, "DevToolsActivePort"), { force: true }).catch(() => {});

  const child: ChildProcess = spawn(
    bin,
    [
      // Headless is the default because a window popping up during a four-hour collection is
      // obnoxious. It is not always equivalent, though: some sites serve a reduced page to
      // HeadlessChrome, and the caller is allowed to ask for a real window instead. That is
      // not evasion — it is running the browser the ordinary way, which is slower and more
      // intrusive, so it has to be asked for rather than assumed.
      ...(opts.headless === false ? [] : ["--headless=new"]),
      "--disable-gpu",
      // Port ZERO, and the number comes back from Chrome rather than being guessed at.
      //
      // This began as a random port in a small range, checked by asking it for
      // `/json/version`. That check cannot tell OUR browser from somebody else's: a
      // developer with their own Chrome on a debugging port, or a second run of this stage,
      // answers it perfectly well — and we would then drive their browser through several
      // hundred Maps navigations while `kill()` terminated only the child we spawned. Low
      // probability, and a genuinely bad outcome when it hits.
      //
      // Zero means "pick a free one", and Chrome writes the number it picked into
      // DevToolsActivePort inside the profile directory, which is ours by construction. No
      // guess, no collision, and no way to attach to a browser we did not start.
      "--remote-debugging-port=0",
      `--user-data-dir=${profile}`,
      "--no-first-run",
      "--no-default-browser-check",
      // A phone-shaped window gets the mobile site, which has a different layout; this is
      // the desktop one the callers' selectors were written against.
      "--window-size=1400,2200",
      // Extra flags the caller needs and this function should not have opinions about.
      // `photos:maps` uses it for `--window-position=-32000,-32000`: that stage has to run
      // headful, because headless is served a reduced Maps page, and a window appearing on
      // somebody's desktop for an hour is the price. Off-screen was measured to return the
      // same photographs as a visible window, so the price is avoidable. Placed last so a
      // caller can override anything above it — Chrome takes the final occurrence of a flag.
      ...(opts.args ?? []),
      "about:blank",
    ],
    { stdio: "ignore", detached: false },
  );

  /**
   * A `ChildProcess` that cannot be spawned emits `'error'`, and an EventEmitter with no
   * listener for `'error'` THROWS — asynchronously, outside the try block below, where
   * nothing can catch it. So a mistyped `CHROME_PATH` would take the whole process down
   * with an ENOENT stack instead of the message `NoBrowserError` exists to print, and the
   * stage's `finishRun(..., "failed", ...)` would never run, leaving a row stuck at
   * `running` until the six-hour reaper found it. Holding the error here turns all of that
   * into a normal rejection, and `activePort` stops waiting the moment it is set.
   */
  let spawnError: Error | null = null;
  child.on("error", (err) => {
    spawnError = err;
  });
  child.on("exit", (code) => {
    spawnError ??= new Error(`Chrome exited with code ${code} before it was ready`);
  });

  try {
    const base = `http://127.0.0.1:${await activePort(profile, () => spawnError)}`;
    const page = await openPage(base);
    try {
      return await fn(page.api);
    } finally {
      page.close();
    }
  } finally {
    await kill(child);
    if (ephemeral) await rm(profile, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Kill the browser, and mean it.
 *
 * Chrome is a process tree — one parent and a renderer per tab — and on Windows
 * `child.kill()` signals only the parent. The renderers survive, keep the profile directory
 * locked, and the next run then fails with "Chrome started but never opened its debugging
 * port": a second Chrome finds the profile already owned, hands its arguments to the live
 * instance, and exits without ever opening the port we asked for. The symptom points at
 * startup and the cause is the previous shutdown, which is why this is worth a comment.
 */
async function kill(child: ChildProcess): Promise<void> {
  if (process.platform !== "win32" || !child.pid) {
    child.kill();
    return;
  }
  // /T takes the tree, /F because a headless Chrome has no window to close politely.
  //
  // AWAITED, and that is the whole point of this being async. Chrome does not release the
  // lock on its profile directory until the last process in the tree is gone, and taskkill
  // is a separate process that takes a moment. Firing it and returning meant the next
  // `withChrome` on the same profile raced the previous one's shutdown and lost: Chrome
  // exits with code 21 — "profile in use" — and the failure surfaces at startup, three
  // lines away from the shutdown that actually caused it.
  const done = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
  await new Promise<void>((resolve) => {
    done.on("exit", () => resolve());
    done.on("error", () => resolve());
    // Never hang a run on a cleanup step. A leaked browser is bad; a stage that never
    // returns is worse.
    setTimeout(resolve, 5_000).unref?.();
  });
}

/**
 * The port Chrome actually opened, read from the profile it opened it in.
 *
 * `DevToolsActivePort` holds the port on its first line and the browser's WebSocket path on
 * its second. It is written after the port is listening and deleted on a clean exit, so its
 * appearance is also the readiness signal — which is why nothing here polls an HTTP endpoint
 * any more. A stale file from a crashed run is the one hazard, and it cannot bite: the file
 * lives in the profile directory and Chrome deletes it on the way out — but a run that was
 * killed leaves it behind, and a PERSISTENT profile (which is how the consent cookie is kept)
 * carries it into the next run, where it would be read instantly and point at a port that is
 * either dead or now belongs to something else. So the caller removes it before spawning,
 * and its reappearance is what this waits for.
 */
async function activePort(profile: string, failed: () => Error | null): Promise<number> {
  const file = join(profile, "DevToolsActivePort");
  for (let i = 0; i < 60; i++) {
    const err = failed();
    // A browser that died is never going to write the file, and waiting the full fifteen
    // seconds to say so would hide the real reason behind a timeout message.
    if (err) throw err instanceof Error && err.message.includes("ENOENT") ? new NoBrowserError() : err;
    try {
      const port = Number((await readFile(file, "utf8")).split("\n")[0]);
      if (Number.isInteger(port) && port > 0) return port;
    } catch {
      // Not written yet. The loop is the wait.
    }
    await sleep(250);
  }
  throw new Error("Chrome started but never reported a debugging port");
}

type CdpMessage = {
  id?: number;
  result?: {
    result?: { value?: unknown };
    exceptionDetails?: unknown;
  };
};

async function openPage(base: string): Promise<{ api: Page; close(): void }> {
  const tab = (await (await fetch(`${base}/json/new?about:blank`, { method: "PUT" })).json()) as {
    webSocketDebuggerUrl: string;
  };
  const ws = new WebSocket(tab.webSocketDebuggerUrl);
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve(), { once: true });
    ws.addEventListener("error", () => reject(new Error("could not attach to Chrome")), {
      once: true,
    });
  });

  let nextId = 0;
  const pending = new Map<number, (msg: CdpMessage) => void>();
  ws.addEventListener("message", (e) => {
    const msg = JSON.parse(String(e.data)) as CdpMessage;
    if (msg.id === undefined) return;
    pending.get(msg.id)?.(msg);
    pending.delete(msg.id);
  });

  const send = (method: string, params: unknown = {}): Promise<CdpMessage> =>
    new Promise((resolve, reject) => {
      const id = ++nextId;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Chrome did not answer ${method}`));
      }, 45_000);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      ws.send(JSON.stringify({ id, method, params }));
    });

  await send("Page.enable");

  const evaluate = async <T,>(expression: string): Promise<T | null> => {
    const msg = await send("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    // An exception in the page is a null answer, not a crashed stage: these expressions
    // reach into a document written by somebody else, and "that element is not there" is a
    // normal outcome every caller already has to handle.
    if (msg.result?.exceptionDetails) return null;
    return (msg.result?.result?.value ?? null) as T | null;
  };

  const api: Page = {
    /**
     * Navigate, and wait for the NEW document — not merely for a complete one.
     *
     * The first version of this polled `document.readyState` straight after
     * `Page.navigate`. That reads the OUTGOING document, which is already `"complete"`, so
     * it returned before the response had committed and every caller then went on to read
     * the previous page. The damage was not a crash: a stage looping over places found the
     * previous place's heading, coordinate and photograph still live, all self-consistent,
     * and a distance gate comparing them to the NEXT place's coordinates would pass — the
     * selection is ordered by drive time, so consecutive outings are geographic neighbours.
     * A wrong photograph that survives every gate is the worst outcome this file can
     * produce, so the wait is now for the document itself to be replaced.
     *
     * A token stamped on the current `window` is the cheapest way to see that: it cannot
     * survive a navigation, so its absence IS the swap. Falling back to a plain readiness
     * wait when the stamp cannot be written (about:blank at startup, a page that refused
     * the evaluate) keeps the first navigation of a session working.
     */
    async goto(url, timeoutMs = 30_000) {
      const token = `wg${Date.now()}${Math.random().toString(36).slice(2)}`;
      const stamped = (await evaluate<boolean>(`(window.__wgNav = ${JSON.stringify(token)}, true)`)) === true;
      await send("Page.navigate", { url });
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const swapped = stamped
          ? (await evaluate<boolean>(`window.__wgNav !== ${JSON.stringify(token)}`)) === true
          : true;
        if (swapped && (await evaluate<string>("document.readyState")) === "complete") return;
        await sleep(250);
      }
      throw new Error(`navigation to ${url} did not complete within ${timeoutMs} ms`);
    },
    evaluate,
    async waitFor<T>(expression: string, timeoutMs = 15_000): Promise<T | null> {
      const deadline = Date.now() + timeoutMs;
      let last: T | null = null;
      while (Date.now() < deadline) {
        last = await evaluate<T>(expression);
        if (Array.isArray(last) ? last.length > 0 : last) return last;
        await sleep(500);
      }
      return last;
    },
  };

  return { api, close: () => ws.close() };
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
