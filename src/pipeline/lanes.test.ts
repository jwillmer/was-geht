import { test } from "node:test";
import assert from "node:assert/strict";
import { laneUpstreams, planLanes, RUN_STAGE_OF_COMMAND } from "./lanes.ts";
import { UPSTREAMS_OF } from "./run.ts";

test("lanes run together, stages inside a lane run in order", () => {
  const plan = planLanes(["photos:tags,photos,wikipedia:geo", "geocode", "photos:web"]);
  assert.ok(plan.ok);
  assert.deepEqual(plan.lanes, [
    ["photos:tags", "photos", "wikipedia:geo"],
    ["geocode"],
    ["photos:web"],
  ]);
  // The three Wikimedia stages share one lane, so the lane holds wikimedia once — plus the
  // local Ollama that wikipedia:geo compresses its extracts through.
  assert.deepEqual(laneUpstreams(plan.lanes[0]!), ["wikimedia", "ollama"]);
  assert.deepEqual(laneUpstreams(plan.lanes[1]!), ["nominatim"]);
});

test("two lanes on one upstream are refused before anything starts", () => {
  const plan = planLanes(["photos", "wikipedia:geo"]);
  assert.ok(!plan.ok);
  assert.match(plan.message, /wikimedia/);
  assert.match(plan.message, /SAME lane/);
});

test("a stage that talks to nothing may sit in any lane", () => {
  const plan = planLanes(["facts,cluster", "geocode"]);
  assert.ok(plan.ok);
  assert.deepEqual(laneUpstreams(plan.lanes[0]!), []);
});

test("approach holds two upstreams, so it collides with either of them", () => {
  assert.deepEqual(laneUpstreams(["approach"]).sort(), ["elevation", "overpass"]);
  const plan = planLanes(["approach", "harvest:osm"]);
  assert.ok(!plan.ok);
  assert.match(plan.message, /overpass/);
});

test("one stage named in two lanes is a typo, including when it holds no upstream", () => {
  const plan = planLanes(["facts,cluster", "harvest:osm,cluster"]);
  assert.ok(!plan.ok);
  assert.match(plan.message, /cluster appears twice/);
});

test("the local Ollama server is an upstream too, so index cannot run beside summarise", () => {
  assert.deepEqual(laneUpstreams(["index"]), ["ollama"]);
  const plan = planLanes(["summarise", "index"]);
  assert.ok(!plan.ok);
  assert.match(plan.message, /ollama/);
});

test("a name off Object.prototype is not a stage", () => {
  // `in` walks the prototype chain: "constructor" and "toString" would both plan cleanly,
  // reach the default arm, print the whole USAGE block and be reported as a success.
  for (const name of ["constructor", "toString", "hasOwnProperty", "__proto__"]) {
    const plan = planLanes([name]);
    assert.ok(!plan.ok, `${name} was accepted as a stage`);
  }
  assert.deepEqual(laneUpstreams(["toString"]), []);
});

test("a command that is not a stage is refused rather than run", () => {
  const plan = planLanes(["coverage", "geocode"]);
  assert.ok(!plan.ok);
  assert.match(plan.message, /coverage/);
});

test("no lanes at all is a usage message, not an empty success", () => {
  const plan = planLanes([]);
  assert.ok(!plan.ok);
  assert.match(plan.message, /at least one lane/);
});

test("every command in a lane names a stage the lock knows about", () => {
  for (const [command, stage] of Object.entries(RUN_STAGE_OF_COMMAND)) {
    if (stage === null) continue; // index: local Ollama, no run row and nothing shared
    assert.ok(
      stage in UPSTREAMS_OF,
      `${command} opens "${stage}", which UPSTREAMS_OF does not declare`,
    );
  }
});
