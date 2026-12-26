import { test } from "node:test";
import assert from "node:assert/strict";
import { writeLimiter } from "./write-limit.ts";

test("a phone back from a day offline gets everything through; a script is slowed down", () => {
  const wait = writeLimiter();
  let now = 0;
  for (let i = 0; i < 300; i++) assert.equal(wait(1, now), 0, `write ${i}`);
  assert.equal(wait(1, now), 1, "the bucket is empty");
  assert.equal(wait(2, now), 0, "another account has its own");

  now += 10_000;
  for (let i = 0; i < 10; i++) assert.equal(wait(1, now), 0, "one a second after that");
  assert.equal(wait(1, now), 1);

  now += 24 * 3_600_000;
  let through = 0;
  while (wait(1, now) === 0) through++;
  assert.equal(through, 300, "never saves up more than the burst");
});
