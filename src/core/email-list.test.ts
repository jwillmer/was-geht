import { test } from "node:test";
import assert from "node:assert/strict";
import { allowedEmailsFrom } from "../api/auth.ts";
import { adminEmailsFromEnv } from "../pipeline/attention.ts";

test("both address lists read what people type, not only commas", (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  for (const raw of [
    "jan@example.com,eva@example.com",
    " Jan@Example.com ; eva@example.com;",
    "jan@example.com\neva@example.com",
    "jan@example.com eva@example.com, jan@example.com",
  ]) {
    assert.deepEqual([...allowedEmailsFrom(raw)!], ["jan@example.com", "eva@example.com"], raw);
    assert.deepEqual(adminEmailsFromEnv({ WASGEHT_ADMIN_EMAILS: raw }), ["jan@example.com", "eva@example.com"], raw);
  }
  assert.deepEqual(adminEmailsFromEnv({}), []);
  assert.equal(warn.mock.callCount(), 0);

  adminEmailsFromEnv({ WASGEHT_ADMIN_EMAILS: "jan.example.com" });
  assert.match(String(warn.mock.calls[0]?.arguments[0]), /WASGEHT_ADMIN_EMAILS entry "jan\.example\.com"/);
});
