import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DEVICE_CONTROLS, deviceOffers } from "./device.js";
import { ROUTE_CLASSES, deviceMay, routeMatcher } from "../../src/api/routes.ts";

/**
 * A wall tablet must not be offered a button the server will refuse, and should not lose one
 * the server allows. `device.js` is the UI's table; `routes.ts` is the truth. The renderers
 * need a browser, which this test run does not have, so what is held here is the table and
 * which controls the pages ask about.
 */

const here = dirname(fileURLToPath(import.meta.url));

/** A template from the table as a concrete path the server would see, `:id` as a number. */
const concrete = (template) => template.replaceAll(":id", "12").replaceAll(":slug", "12");

test("a control is offered on a device exactly when the allow-list lets every route it calls through", () => {
  for (const [name, control] of Object.entries(DEVICE_CONTROLS)) {
    assert.ok(control.routes.length, `${name} names no route`);
    const allowed = control.routes.map(([method, path]) => deviceMay(method, concrete(path)));
    if (control.device) {
      // The valuable direction: an offered control whose request would come back 403.
      for (const [i, [method, path]] of control.routes.entries()) {
        assert.ok(allowed[i], `${name} is offered on a device, but ${method} ${path} is denied to it`);
      }
    } else {
      assert.ok(allowed.some((ok) => !ok), `${name} is hidden on a device, but every route it calls is allowed`);
    }
    assert.equal(deviceOffers(name), control.device, name);
  }
});

test("every route a control names is one the server classifies", () => {
  for (const [name, control] of Object.entries(DEVICE_CONTROLS)) {
    for (const [method, path] of control.routes) {
      const known = ROUTE_CLASSES.some((r) => r.method === method && routeMatcher(r.path).test(concrete(path)));
      assert.ok(known, `${name}: ${method} ${path} is not in routes.ts`);
    }
  }
});

test("a control nobody listed is not offered on a device", () => {
  assert.equal(deviceOffers("somethingNew"), false);
  assert.equal(deviceOffers("toString"), false);
});

test("the pages ask only about controls the table knows, and the table holds nothing unused", () => {
  const asked = new Set();
  for (const file of readdirSync(here).filter((f) => f.endsWith(".js"))) {
    const src = readFileSync(join(here, file), "utf8");
    for (const m of src.matchAll(/deviceMayUi\("([^"]+)"\)/g)) asked.add(m[1]);
  }
  assert.ok(asked.size >= 6, `only ${asked.size} controls asked about`);
  for (const name of asked) assert.ok(Object.hasOwn(DEVICE_CONTROLS, name), `pages ask about unknown control ${name}`);
  // A kept control is never asked about (it is simply drawn), so only the hidden ones must be.
  for (const [name, control] of Object.entries(DEVICE_CONTROLS)) {
    if (!control.device) assert.ok(asked.has(name), `${name} is hidden on a device but no page checks it`);
  }
});
