import { test } from "node:test";
import assert from "node:assert/strict";
import { createECDH, randomBytes } from "node:crypto";
import { createServer, request, type ServerResponse } from "node:http";
import { type AddressInfo, connect } from "node:net";
import sharp from "sharp";
import { openTestDb, startServer } from "./test-server.ts";

/** An update stops the container: what is under way gets finished, and nobody has to be killed. */

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  test(`${signal}: the write under way is finished, then the process ends by itself`, async () => {
    const app = await startServer({ WASGEHT_AUTH: "off" });
    const ended = new Promise<[number | null, string | null]>((done) => app.child.on("exit", (code, by) => done([code, by])));
    // Leaves a connection open for a next request, which must not hold the stop up.
    await (await fetch(`${app.origin}/healthz`)).arrayBuffer();
    // As does one that a browser or a proxy opened ahead of time and has asked nothing on yet.
    const spare = connect(Number(new URL(app.origin).port), "127.0.0.1");
    spare.on("error", () => {});
    await new Promise<void>((up) => spare.on("connect", () => up()));

    const body = JSON.stringify({ name: "Sommer" });
    const at = new URL(app.origin);
    const answer = new Promise<number>((resolve, reject) => {
      const req = request({
        host: at.hostname, port: at.port, method: "POST", path: "/api/collections",
        headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body), expect: "100-continue" },
      }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on("error", reject);
      // The server has the request and waits for its body: now it is told to stop.
      req.on("continue", () => {
        app.child.stdout!.on("data", () => {
          // Once: the log may arrive in several pieces.
          if (!req.writableEnded && app.output().includes(`${signal}: stopping`)) req.end(body);
        });
        app.child.kill(signal);
      });
    });

    assert.equal(await answer, 201);
    assert.deepEqual(await ended, [0, null], app.output());
    const db = openTestDb(app.dbPath);
    assert.equal((db.prepare("SELECT count(*) AS n FROM collection WHERE unseal(name) = 'Sommer'").get() as { n: number }).n, 1);
    db.close();
  });
}

test("a message on its way to a phone is seen through, so it is not sent again after the restart", async () => {
  let arrived!: (answer: ServerResponse) => void;
  const push = new Promise<ServerResponse>((resolve) => (arrived = resolve));
  const pushService = createServer((_req, res) => arrived(res));
  await new Promise<void>((up) => pushService.listen(0, "127.0.0.1", up));
  try {
    const server = createECDH("prime256v1");
    const phone = createECDH("prime256v1");
    const publicKey = server.generateKeys().toString("base64url");
    // Left-padded: a scalar with leading zeros comes out shorter than its 32 octets.
    const privateKey = Buffer.concat([Buffer.alloc(32), server.getPrivateKey()]).subarray(-32).toString("base64url");
    const app = await startServer({
      WASGEHT_AUTH: "off", WASGEHT_PHOTO_UPLOADS: "on",
      VAPID_PUBLIC_KEY: publicKey, VAPID_PRIVATE_KEY: privateKey, VAPID_SUBJECT: "mailto:test@example.org",
      WG_PUSH_SERVICE: `http://127.0.0.1:${(pushService.address() as AddressInfo).port}/`,
    });
    const ended = new Promise<number | null>((done) => app.child.on("exit", done));
    const now = "2026-09-02T00:00:00Z";
    const db = openTestDb(app.dbPath);
    db.prepare(
      `INSERT INTO outing (id, slug, name, name_norm, lat, lon, geohash7, status, discovery, drive_minutes, created_at, updated_at)
       VALUES (9001, 'eins', 'Eins', 'eins', 48.5, 9.2, 'u0v9abc', 'published', 'anchor', 10, ?, ?)`,
    ).run(now, now);
    db.prepare(
      `INSERT INTO push_subscription (user_id, endpoint, p256dh, auth, created_at, last_seen_at) VALUES (1, ?, ?, ?, ?, ?)`,
    ).run(
      "https://fcm.googleapis.com/fcm/send/phone",
      phone.generateKeys().toString("base64url"), randomBytes(16).toString("base64url"), now, now,
    );
    db.close();

    // The upload is answered at once; the word to the admin's phone goes out after it.
    const photo = await sharp({ create: { width: 64, height: 48, channels: 3, background: "green" } }).jpeg().toBuffer();
    const sent = await fetch(`${app.origin}/api/outings/9001/photos?licence=CC0-1.0&author=Anna&own=1&people=1`, {
      method: "POST", headers: { "content-type": "image/jpeg" }, body: photo,
    });
    assert.equal(sent.status, 201, await sent.text());
    const answer = await push;
    const stopping = new Promise<void>((seen) => {
      app.child.stdout!.on("data", () => {
        if (app.output().includes("SIGTERM: stopping")) seen();
      });
    });
    app.child.kill("SIGTERM");
    await stopping;
    answer.writeHead(201).end();

    assert.equal(await ended, 0, app.output());
    const after = openTestDb(app.dbPath);
    const row = after.prepare("SELECT last_ok_at FROM push_subscription").get() as { last_ok_at: string | null };
    after.close();
    assert.notEqual(row.last_ok_at, null, "the delivery is on record");
  } finally {
    pushService.close();
    pushService.closeAllConnections();
  }
});
