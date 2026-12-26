import { test } from "node:test";
import assert from "node:assert/strict";
import { request } from "node:http";
import { openTestDb, startServer } from "./test-server.ts";

/** An update stops the container: what is under way gets finished, and nobody has to be killed. */

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  test(`${signal}: the write under way is finished, then the process ends by itself`, async () => {
    const app = await startServer({ WASGEHT_AUTH: "off" });
    const ended = new Promise<[number | null, string | null]>((done) => app.child.on("exit", (code, by) => done([code, by])));
    // Leaves a connection open for a next request, which must not hold the stop up.
    await (await fetch(`${app.origin}/healthz`)).arrayBuffer();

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
          if (app.output().includes(`${signal}: stopping`)) req.end(body);
        });
        app.child.kill(signal);
      });
    });

    assert.equal(await answer, 201);
    assert.deepEqual(await ended, [0, null], app.output());
    const db = openTestDb(app.dbPath);
    assert.equal((db.prepare("SELECT count(*) AS n FROM collection WHERE name = 'Sommer'").get() as { n: number }).n, 1);
    db.close();
  });
}
