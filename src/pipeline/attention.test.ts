import { mock, test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createECDH, randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { HOUSEHOLD_USER_ID } from "../db/index.ts";
import type { Db } from "../db/index.ts";
import { installSeal } from "../db/seal.ts";
import { b64u, unb64u, type VapidKeys } from "../push/crypto.ts";
import { subscribe } from "../push/subscriptions.ts";
import { finishRun, startRun } from "./run.ts";
import type { RefreshSummary } from "./events-refresh.ts";
import { eventsRefreshScheduler, startEventsRefresh } from "./events-schedule.ts";
import { attentionText, attentionWebhookFromEnv, notifyAdmins } from "./attention.ts";
import type { TownResult } from "./stages/harvest-events.ts";
import { dumpSettingsFromEnv } from "./dumps.ts";
import { createHouseholdOfOne } from "../core/household.ts";

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), "../db/migrations");

function freshDb(): Db {
  const db = new DatabaseSync(":memory:");
  installSeal(db);
  db.exec("PRAGMA foreign_keys = ON");
  for (const f of readdirSync(migrationsDir).filter((f) => f.endsWith(".sql")).sort()) {
    db.exec(readFileSync(join(migrationsDir, f), "utf8"));
  }
  return db;
}

// The household's wall clock is Europe/Berlin; in November that is UTC+1.
const at = (local: string): Date => new Date(`${local}+01:00`);

const VAPID: VapidKeys = {
  publicKey: unb64u(
    "BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8",
  ),
  privateKey: unb64u("yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw"),
  subject: "mailto:jan@example.invalid",
};

/**
 * Several nights of the scheduler against a real database. Each night's refresh is a fake that
 * writes its `events-refresh` row the way `refreshEvents` does, with the towns given for it.
 */
function nights(
  db: Db,
  plan: Array<{ towns?: TownResult[]; venues?: TownResult[]; failed?: string; crash?: boolean; manualAfter?: TownResult[] }>,
) {
  const alerts: string[] = [];
  let night = 0;
  const scheduler = eventsRefreshScheduler(db, { enabled: true, at: "03:30" }, {
    run: async () => {
      const p = plan[night++]!;
      if (p.crash) throw new Error("database is locked");
      const summary: RefreshSummary = {
        ok: !p.failed,
        ms: 1,
        stages: [
          { command: "harvest:events", status: "ok", ms: 1, counts: {} },
          ...(p.failed ? [{ command: p.failed, status: "failed" as const, ms: 1, counts: {}, error: "HTTP 429" }] : []),
        ],
        ...(p.towns ? { towns: p.towns } : {}),
        ...(p.venues ? { venues: p.venues } : {}),
        trigger: "nightly",
      };
      finishRun(db, startRun(db, "events-refresh"), summary.ok ? "ok" : "failed", summary);
      if (p.manualAfter) {
        // `pnpm pipeline events:refresh` at the keyboard during the day.
        finishRun(db, startRun(db, "events-refresh"), "ok", {
          ok: true, ms: 1, stages: [], towns: p.manualAfter, trigger: "manual",
        });
      }
      return summary;
    },
    alert: async (text) => {
      alerts.push(text);
    },
    log: () => {},
    logError: () => {},
    timeZone: "Europe/Berlin",
  });
  const runAll = async (): Promise<string[][]> => {
    const perNight: string[][] = [];
    scheduler.tick(at("2026-11-20T01:00:00"));
    for (let i = 0; i < plan.length; i++) {
      const before = alerts.length;
      scheduler.tick(at(`2026-11-${21 + i}T03:30:00`));
      await scheduler.idle();
      perNight.push(alerts.slice(before));
    }
    return perNight;
  };
  return runAll;
}

const town = (name: string, events: number): TownResult => ({ town: name, events, outcome: "ok" });

test("a calendar that drops to 0 is named on the second empty night, once", async () => {
  const db = freshDb();
  const perNight = await nights(db, [
    { towns: [town("Schelklingen", 12), town("Mötzingen", 4), town("Dettingen", 9)] },
    { towns: [town("Schelklingen", 0), town("Mötzingen", 0), town("Dettingen", 9)] },
    { towns: [town("Schelklingen", 0), town("Mötzingen", 0), town("Dettingen", 0)] },
    { towns: [town("Schelklingen", 0), town("Mötzingen", 0), town("Dettingen", 7)] },
  ])();
  assert.deepEqual(perNight[0], []);
  assert.deepEqual(perNight[1], [], "one empty night does not cry wolf");
  assert.deepEqual(perNight[2], ["Wohin: 2 Kalender liefern nichts mehr: Schelklingen, Mötzingen"]);
  assert.deepEqual(perNight[3], [], "said once; Dettingen's single empty night is not news either");
});

test("a manual refresh between two nights is not one of the nights", async () => {
  const db = freshDb();
  const perNight = await nights(db, [
    { towns: [town("Schelklingen", 12)] },
    { towns: [town("Schelklingen", 0)], manualAfter: [town("Schelklingen", 0)] },
    { towns: [town("Schelklingen", 0)] },
  ])();
  assert.deepEqual(perNight[2], ["Wohin: 1 Kalender liefert nichts mehr: Schelklingen"]);
});

test("a town that never delivered does not count", async () => {
  const db = freshDb();
  const perNight = await nights(db, [
    { towns: [town("Leer", 0)] },
    { towns: [town("Leer", 0)] },
    { towns: [town("Leer", 0)] },
  ])();
  assert.deepEqual(perNight.flat(), []);
});

test("a failed stage or a crash is one notice; a fine night is none", async () => {
  const db = freshDb();
  const perNight = await nights(db, [
    { towns: [town("A", 3)] },
    { towns: [town("A", 3)], failed: "events:geocode" },
    { crash: true },
  ])();
  assert.deepEqual(perNight[0], []);
  assert.deepEqual(perNight[1], ["Wohin: Schritt fehlgeschlagen: events:geocode"]);
  assert.deepEqual(perNight[2], ["Wohin: Nächtlicher Abgleich abgebrochen"]);
});

const counts = (name: string, events: number, upcoming?: number): TownResult =>
  ({ ...town(name, events), ...(upcoming === undefined ? {} : { upcoming }) });

test("a calendar that loses most of its events is named on the second such night, once", async () => {
  const db = freshDb();
  const normal = [counts("Pager", 80), counts("Klein", 8), counts("Schwankt", 60), counts("Zeitweise", 50)];
  const broken = [counts("Pager", 10), counts("Klein", 1), counts("Schwankt", 30), counts("Zeitweise", 5)];
  const perNight = await nights(db, [
    { towns: normal }, { towns: normal }, { towns: normal }, { towns: normal },
    { towns: broken },
    { towns: [...broken.slice(0, 3), counts("Zeitweise", 50)] },
    { towns: broken },
  ])();
  assert.deepEqual(perNight.slice(0, 5).flat(), [], "one thin night does not cry wolf");
  assert.deepEqual(perNight[5], ["Wohin: 1 Kalender liefert viel weniger als sonst: Pager"]);
  assert.deepEqual(perNight[6], [], "said once; a calendar of eight is too small to judge");
});

test("only Termine still to come count, once the nights record them", async () => {
  const db = freshDb();
  const perNight = await nights(db, [
    // Two nights from before `upcoming` was recorded, then the count that knows better.
    { towns: [counts("Alt", 100), counts("Leer", 40)] },
    { towns: [counts("Alt", 100), counts("Leer", 40)] },
    { towns: [counts("Alt", 100, 20), counts("Leer", 40, 30)] },
    { towns: [counts("Alt", 100, 20), counts("Leer", 40, 30)] },
    { towns: [counts("Alt", 100, 20), counts("Leer", 40, 30)] },
    { towns: [counts("Alt", 100, 4), counts("Leer", 40, 0)] },
    { towns: [counts("Alt", 100, 4), counts("Leer", 40, 0)] },
  ])();
  assert.deepEqual(perNight.slice(0, 6).flat(), [], "a calendar full of past dates is not a collapse by itself");
  assert.deepEqual(perNight[6], [
    "Wohin: 1 Kalender liefert nichts mehr: Leer; 1 Kalender liefert viel weniger als sonst: Alt",
  ]);
});

test("a venue calendar is watched like a town's", async () => {
  const db = freshDb();
  const museum = (events: number, outcome: TownResult["outcome"] = "ok"): TownResult[] =>
    [{ town: "Freilichtmuseum Beuren", events, outcome }];
  const perNight = await nights(db, [
    { towns: [town("A", 3)], venues: museum(40) },
    { towns: [town("A", 3)], venues: museum(0, "failed") },
    { towns: [town("A", 3)], venues: museum(0, "failed") },
  ])();
  assert.deepEqual(perNight, [[], [], ["Wohin: 1 Kalender liefert nichts mehr: Freilichtmuseum Beuren"]]);
});

test("a server that starts after the nights stopped running says so, and only then", () => {
  const started = (finished: string | null, now: string, enabled = true): string[] => {
    const db = freshDb();
    const add = (at: string, trigger: string) =>
      db.prepare("INSERT INTO pipeline_run (stage, started_at, finished_at, status, stats) VALUES ('events-refresh', ?, ?, 'ok', ?)")
        .run(at, at, JSON.stringify({ trigger }));
    if (finished) add(finished, "nightly");
    add(now, "manual");
    const alerts: string[] = [];
    mock.timers.enable({ apis: ["Date"], now: new Date(now) });
    let timer: NodeJS.Timeout | null = null;
    try {
      timer = startEventsRefresh(db, { enabled, at: "03:30" }, { dir: null, keep: 14 }, async (text) => {
        alerts.push(text);
      }, { ...dumpSettingsFromEnv({}), enabled: false });
    } finally {
      if (timer) clearInterval(timer);
      mock.timers.reset();
    }
    return alerts;
  };
  assert.deepEqual(started("2026-11-22T02:41:00Z", "2026-11-25T09:00:00Z"), [
    "Wohin: Der nächtliche Abgleich ist zuletzt am 22.11. um 03:41 Uhr durchgelaufen. Die Termine können veraltet sein.",
  ]);
  assert.deepEqual(started("2026-11-24T02:41:00Z", "2026-11-25T09:00:00Z"), [], "30 hours: tonight's run is due");
  assert.deepEqual(started(null, "2026-11-25T09:00:00Z"), [], "a new install");
  assert.deepEqual(started("2026-11-22T02:41:00Z", "2026-11-25T09:00:00Z", false), [], "switched off on purpose");
});

test("a failed backup is named in the notice", () => {
  assert.equal(
    attentionText({ summary: null, crashed: null, backup: { ok: false, dir: "/b", error: "ENOSPC" }, silent: [], collapsed: [] }),
    "Wohin: Datenbank-Sicherung fehlgeschlagen",
  );
});

test("an alert that throws never fails the night", async () => {
  const db = freshDb();
  const errors: string[] = [];
  const s = eventsRefreshScheduler(db, { enabled: true, at: "03:30" }, {
    run: async () => ({ ok: false, ms: 1, trigger: "nightly", stages: [{ command: "harvest:events", status: "failed", ms: 1, counts: {}, error: "x" }] }),
    alert: async () => {
      throw new Error("push service down");
    },
    log: () => {},
    logError: (l) => errors.push(l),
    timeZone: "Europe/Berlin",
  });
  s.tick(at("2026-11-25T01:00:00"));
  s.tick(at("2026-11-25T03:30:00"));
  await s.idle();
  assert.equal(errors.length, 1);
  assert.match(errors[0]!, /push service down.*Schritt fehlgeschlagen/);
});

test("without push configured the notice is a warning with the same text", async () => {
  const db = freshDb();
  const warnings: string[] = [];
  await notifyAdmins(db, "Wohin: X", { vapid: null, adminEmails: [], warn: (l) => warnings.push(l) });
  assert.deepEqual(warnings, ["attention (push not configured): Wohin: X"]);
});

function phone(db: Db, userId: number, endpoint: string): void {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  subscribe(db, userId, { endpoint, p256dh: b64u(ecdh.getPublicKey()), auth: b64u(randomBytes(16)) });
}

test("the notice goes to the admins' phones only, one push each", async () => {
  const db = freshDb();
  db.prepare(
    `INSERT INTO app_user (id, google_sub, email, display_name, is_owner, created_at, last_login_at)
     VALUES (2, '98', 'Admin@Example.com', 'A', 0, '2026-09-02T00:00:00Z', '2026-09-02T00:00:00Z'),
            (3, '99', 'kid@example.com', 'K', 0, '2026-09-02T00:00:00Z', '2026-09-02T00:00:00Z')`,
  ).run();
  for (const id of [2, 3]) createHouseholdOfOne(db, id, null, "2026-09-02T00:00:00Z");
  phone(db, 2, "https://fcm.googleapis.com/fcm/send/admin");
  phone(db, 3, "https://fcm.googleapis.com/fcm/send/family");
  phone(db, HOUSEHOLD_USER_ID, "https://fcm.googleapis.com/fcm/send/owner");

  const hit: string[] = [];
  const fetchImpl = (async (url: string | URL) => {
    hit.push(String(url));
    return new Response(null, { status: 201 });
  }) as typeof fetch;
  await notifyAdmins(db, "Wohin: X", {
    vapid: VAPID,
    adminEmails: ["admin@example.com"],
    warn: () => assert.fail("no warning expected"),
    fetchImpl,
  });
  assert.deepEqual(hit.sort(), ["https://fcm.googleapis.com/fcm/send/admin", "https://fcm.googleapis.com/fcm/send/owner"]);
});

test("a push service that refuses is a warning, never a throw", async () => {
  const db = freshDb();
  phone(db, HOUSEHOLD_USER_ID, "https://fcm.googleapis.com/fcm/send/owner");
  const warnings: string[] = [];
  const fetchImpl = (async () => {
    throw new Error("network down");
  }) as typeof fetch;
  await notifyAdmins(db, "Wohin: X", { vapid: VAPID, adminEmails: [], warn: (l) => warnings.push(l), fetchImpl });
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /push reached no phone, 1 failed.*Wohin: X/);
});

test("the webhook gets the notice as JSON, and with it no phone is no warning", async () => {
  const db = freshDb();
  const calls: Array<{ url: string; body: string }> = [];
  const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
    calls.push({ url: String(url), body: String(init?.body) });
    return new Response(null, { status: 200 });
  }) as typeof fetch;
  const warnings: string[] = [];
  await notifyAdmins(db, "Wohin: X", {
    vapid: VAPID, adminEmails: [], warn: (l) => warnings.push(l), fetchImpl,
    webhook: "http://ha.example.invalid/api/webhook/abc",
  });
  assert.deepEqual(calls, [{ url: "http://ha.example.invalid/api/webhook/abc", body: '{"message":"Wohin: X"}' }]);
  assert.equal(warnings.length, 0);
  await notifyAdmins(db, "Wohin: Y", { vapid: null, adminEmails: [], warn: (l) => warnings.push(l), fetchImpl, webhook: "http://ha.example.invalid/x" });
  assert.equal(warnings.length, 0, "push off is fine while the webhook took it");
});

test("a webhook that fails is a warning without the URL, and push still goes", async () => {
  const db = freshDb();
  phone(db, HOUSEHOLD_USER_ID, "https://fcm.googleapis.com/fcm/send/owner");
  const hit: string[] = [];
  const fetchImpl = (async (url: string | URL) => {
    hit.push(String(url));
    return new Response(null, { status: String(url).includes("secret-id") ? 500 : 201 });
  }) as typeof fetch;
  const warnings: string[] = [];
  await notifyAdmins(db, "Wohin: X", {
    vapid: VAPID, adminEmails: [], warn: (l) => warnings.push(l), fetchImpl,
    webhook: "http://ha.example.invalid/api/webhook/secret-id",
  });
  assert.deepEqual(warnings, ["attention (webhook answered HTTP 500): Wohin: X"]);
  assert.ok(hit.includes("https://fcm.googleapis.com/fcm/send/owner"), "the phone still got it");
});

test("the webhook setting takes http(s) URLs and reports anything else by length only", () => {
  assert.deepEqual(attentionWebhookFromEnv({}), { url: null, error: null });
  assert.equal(attentionWebhookFromEnv({ WASGEHT_ATTENTION_WEBHOOK: " https://x.invalid/h " }).url, "https://x.invalid/h");
  const bad = attentionWebhookFromEnv({ WASGEHT_ATTENTION_WEBHOOK: "ftp://secret" });
  assert.equal(bad.url, null);
  assert.ok(!bad.error!.includes("secret") && bad.error!.includes("12 characters"));
});
