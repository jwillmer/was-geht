import { test } from "node:test";
import assert from "node:assert/strict";
import type { Db } from "../db/index.ts";
import type { RefreshSummary } from "./events-refresh.ts";
import { eventsRefreshScheduler, refreshSettingsFromEnv, startEventsRefresh } from "./events-schedule.ts";
import { dumpSettingsFromEnv } from "./dumps.ts";

// The household's wall clock is Europe/Berlin; in November that is UTC+1.
const at = (local: string): Date => new Date(`${local}+01:00`);
const db = {} as Db;
const okSummary: RefreshSummary = {
  ok: true,
  trigger: "nightly",
  ms: 1000,
  stages: [{ command: "harvest:events", status: "ok", ms: 1000, counts: { inserted: 5 } }],
};

function harness(run: () => Promise<RefreshSummary>) {
  const lines: string[] = [];
  let calls = 0;
  const scheduler = eventsRefreshScheduler(db, { enabled: true, at: "03:30" }, {
    run: () => {
      calls++;
      return run();
    },
    log: (line) => lines.push(line),
    timeZone: "Europe/Berlin",
  });
  return { scheduler, lines, calls: () => calls };
}

test("settings: off unless switched on, 03:30 unless told otherwise", () => {
  assert.deepEqual(refreshSettingsFromEnv({}).settings, { enabled: false, at: "03:30" });
  assert.deepEqual(
    refreshSettingsFromEnv({ WASGEHT_EVENTS_REFRESH: "on", WASGEHT_EVENTS_REFRESH_AT: "4:05" }).settings,
    { enabled: true, at: "04:05" },
  );
  const bad = refreshSettingsFromEnv({ WASGEHT_EVENTS_REFRESH: "true", WASGEHT_EVENTS_REFRESH_AT: "25:00" });
  assert.deepEqual(bad.settings, { enabled: true, at: "03:30" });
  assert.match(bad.error ?? "", /WASGEHT_EVENTS_REFRESH_AT.*25:00/);
});

test("fires once at the configured local time, not at start-up after it", async () => {
  const h = harness(async () => okSummary);
  // Started at 10:00: today's slot has passed, so a restart does not trigger a harvest.
  assert.equal(h.scheduler.tick(at("2026-11-25T10:00:00")), "waiting");
  assert.equal(h.scheduler.tick(at("2026-11-26T03:29:00")), "waiting");
  assert.equal(h.scheduler.tick(at("2026-11-26T03:30:00")), "started");
  await h.scheduler.idle();
  assert.equal(h.scheduler.tick(at("2026-11-26T03:31:00")), "waiting", "once a night");
  assert.equal(h.calls(), 1);
  assert.ok(h.lines.some((l) => /events refresh: done.*inserted 5/.test(l)), h.lines.join("\n"));
});

test("a run still going when the next is due is skipped with a log line", async () => {
  let finish: (s: RefreshSummary) => void = () => {};
  const h = harness(() => new Promise((resolve) => (finish = resolve)));
  h.scheduler.tick(at("2026-11-25T01:00:00"));
  assert.equal(h.scheduler.tick(at("2026-11-25T03:30:00")), "started");
  assert.equal(h.scheduler.tick(at("2026-11-26T03:30:00")), "skipped");
  assert.ok(h.lines.some((l) => /skipped.*still running/.test(l)));
  finish(okSummary);
  await h.scheduler.idle();
  assert.equal(h.calls(), 1);
});

test("a throwing run is logged, does not escape, and is tried again the next night only", async () => {
  const h = harness(async () => {
    throw new Error("database is locked");
  });
  h.scheduler.tick(at("2026-11-25T01:00:00"));
  assert.equal(h.scheduler.tick(at("2026-11-25T03:30:00")), "started");
  await h.scheduler.idle();
  assert.ok(h.lines.some((l) => /events refresh: crashed.*database is locked/.test(l)));
  assert.equal(h.scheduler.tick(at("2026-11-25T03:31:00")), "waiting", "no retry loop");
  assert.equal(h.scheduler.tick(at("2026-11-26T03:30:00")), "started");
  await h.scheduler.idle();
  assert.equal(h.calls(), 2);
});

test("a failed stage is named with its cause in the end line", async () => {
  const h = harness(async () => ({
    ok: false,
    ms: 2000,
    trigger: "nightly",
    stages: [
      { command: "harvest:events", status: "ok", ms: 1000, counts: { inserted: 5 } },
      { command: "events:geocode", status: "failed", ms: 1000, counts: {}, error: "HTTP 429" },
    ],
  }));
  h.scheduler.tick(at("2026-11-25T01:00:00"));
  h.scheduler.tick(at("2026-11-25T03:30:00"));
  await h.scheduler.idle();
  assert.ok(h.lines.some((l) => /events:geocode failed: HTTP 429/.test(l)), h.lines.join("\n"));
});

test("does nothing when switched off", () => {
  let calls = 0;
  const s = eventsRefreshScheduler(db, { enabled: false, at: "03:30" }, {
    run: async () => {
      calls++;
      return okSummary;
    },
    log: () => {},
    timeZone: "Europe/Berlin",
  });
  s.tick(at("2026-11-25T01:00:00"));
  assert.equal(s.tick(at("2026-11-25T03:30:00")), "off");
  assert.equal(calls, 0);
});

test("the backup runs in the same slot after the refresh, and on its own when the refresh is off", async () => {
  const order: string[] = [];
  const backup = async (now: Date) => {
    order.push(`backup ${now.toISOString()}`);
    return { ok: true as const, file: "/backup/was-geht-20261125-0330.db", removed: [] };
  };
  const both = eventsRefreshScheduler(db, { enabled: true, at: "03:30" }, {
    run: async () => {
      order.push("refresh");
      return okSummary;
    },
    backup,
    log: () => {},
    timeZone: "Europe/Berlin",
  });
  both.tick(at("2026-11-25T01:00:00"));
  both.tick(at("2026-11-25T03:30:00"));
  await both.idle();
  assert.deepEqual(order, ["refresh", "backup 2026-11-25T02:30:00.000Z"]);

  order.length = 0;
  const alone = eventsRefreshScheduler(db, { enabled: false, at: "03:30" }, {
    run: async () => {
      order.push("refresh");
      return okSummary;
    },
    backup,
    log: () => {},
    timeZone: "Europe/Berlin",
  });
  alone.tick(at("2026-11-25T01:00:00"));
  assert.equal(alone.tick(at("2026-11-25T03:30:00")), "started");
  await alone.idle();
  assert.deepEqual(order, ["backup 2026-11-25T02:30:00.000Z"]);
});

test("a failed backup is logged as an error naming the directory, after a crashed refresh too", async () => {
  const lines: string[] = [];
  const errors: string[] = [];
  const s = eventsRefreshScheduler(db, { enabled: true, at: "03:30" }, {
    run: async () => {
      throw new Error("database is locked");
    },
    backup: async () => ({ ok: false, dir: "/backup", error: "ENOSPC: no space left on device" }),
    log: (l) => lines.push(l),
    logError: (l) => errors.push(l),
    timeZone: "Europe/Berlin",
  });
  s.tick(at("2026-11-25T01:00:00"));
  s.tick(at("2026-11-25T03:30:00"));
  await s.idle();
  assert.ok(lines.some((l) => /crashed/.test(l)));
  assert.deepEqual(errors, ["backup: FAILED in /backup — ENOSPC: no space left on device"]);
});

test("a step that throws where nothing expected it is logged with its name, and the next night runs", async () => {
  const errors: string[] = [];
  let calls = 0;
  const s = eventsRefreshScheduler(db, { enabled: true, at: "03:30" }, {
    run: async () => {
      calls++;
      return okSummary;
    },
    // Not a rejected promise: a plain throw, which no `.catch` on the call would see.
    backup: () => {
      throw new Error("disk vanished");
    },
    log: () => {},
    logError: (l) => errors.push(l),
    timeZone: "Europe/Berlin",
  });
  s.tick(at("2026-11-25T01:00:00"));
  s.tick(at("2026-11-25T03:30:00"));
  await s.idle();
  assert.equal(errors.length, 1);
  assert.match(errors[0]!, /backup.*disk vanished/);
  assert.equal(s.tick(at("2026-11-26T03:30:00")), "started");
  await s.idle();
  assert.equal(calls, 2);
});

test("the dumps run last in the slot, with the refresh and the backup off too, and only when given", async () => {
  const order: string[] = [];
  const errors: string[] = [];
  const deps = {
    run: async () => {
      order.push("refresh");
      return okSummary;
    },
    backup: async () => {
      order.push("backup");
      return { ok: true as const, file: "/backup/x.db", removed: [] };
    },
    dumps: async () => {
      order.push("dumps");
      return { ok: true as const, dir: "/data/dumps", written: [], removed: [] };
    },
    log: () => {},
    logError: (l: string) => errors.push(l),
    timeZone: "Europe/Berlin",
  };
  const all = eventsRefreshScheduler(db, { enabled: true, at: "03:30" }, deps);
  all.tick(at("2026-11-25T01:00:00"));
  all.tick(at("2026-11-25T03:30:00"));
  await all.idle();
  assert.deepEqual(order, ["refresh", "backup", "dumps"]);

  order.length = 0;
  const { run: _run, backup: _backup, ...dumpsOnly } = deps;
  const alone = eventsRefreshScheduler(db, { enabled: false, at: "03:30" }, dumpsOnly);
  alone.tick(at("2026-11-25T01:00:00"));
  assert.equal(alone.tick(at("2026-11-25T03:30:00")), "started");
  await alone.idle();
  assert.deepEqual(order, ["dumps"]);

  const failing = eventsRefreshScheduler(db, { enabled: false, at: "03:30" }, {
    ...dumpsOnly,
    dumps: async () => ({ ok: false as const, dir: "/data/dumps", error: "EACCES" }),
  });
  failing.tick(at("2026-11-25T01:00:00"));
  failing.tick(at("2026-11-25T03:30:00"));
  await failing.idle();
  assert.deepEqual(errors, ["dumps: FAILED in /data/dumps — EACCES"]);
});

test("the dumps are switched on only by WASGEHT_DUMPS", () => {
  assert.equal(dumpSettingsFromEnv({}).enabled, false);
  assert.equal(dumpSettingsFromEnv({ WASGEHT_DUMPS: "off" }).enabled, false);
  assert.equal(dumpSettingsFromEnv({ WASGEHT_DUMPS: "on" }).enabled, true);
  // Off, refresh off, no backup: no timer at all.
  assert.equal(startEventsRefresh(db, { enabled: false, at: "03:30" }, { dir: null, keep: 14 }, undefined, {
    enabled: false,
    dir: "/nowhere",
    origin: "",
  }), null);
});
