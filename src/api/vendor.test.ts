import { test } from "node:test";
import assert from "node:assert/strict";
import { statSync } from "node:fs";
import { VENDOR_FILES } from "./vendor.ts";

/**
 * A library upgrade that renames its browser build would not fail anywhere else: the static
 * route would answer the app shell for the missing file, and the map would simply not open.
 */
test("every vendored map file is installed where the list says", () => {
  assert.ok(VENDOR_FILES.size > 0);
  for (const [url, file] of VENDOR_FILES) {
    assert.ok(url.startsWith("/vendor/"), url);
    assert.ok(statSync(file).isFile(), `${url} -> ${file}`);
  }
});
