import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CLOUD_CHAT_URL,
  CLOUD_MODELS,
  cloudHeaders,
  cloudStats,
  cloudUsable,
  generate,
  parseCloudReply,
  unfenceJson,
} from "./ollama.ts";

/**
 * Nothing here touches the network. The cloud tier is a policy question — may this key be
 * used, may it be used for THIS model, may it be sent to THIS host, and what does the answer
 * mean — and every one of those is decidable in memory. The HTTP call in between is four
 * lines of `fetch`.
 */

const withKey = <T>(key: string | undefined, fn: () => T): T => {
  const before = process.env.OLLAMA_CLOUD_KEY;
  if (key === undefined) delete process.env.OLLAMA_CLOUD_KEY;
  else process.env.OLLAMA_CLOUD_KEY = key;
  try {
    return fn();
  } finally {
    if (before === undefined) delete process.env.OLLAMA_CLOUD_KEY;
    else process.env.OLLAMA_CLOUD_KEY = before;
  }
};

test("no key means no cloud, whatever the caller asks for", () => {
  withKey(undefined, () => {
    for (const model of CLOUD_MODELS) assert.equal(cloudUsable(model), false);
  });
});

test("a blank key is not a key", () => {
  withKey("   ", () => assert.equal(cloudUsable("gemma4:31b"), false));
});

test("with a key, only the free models are usable", () => {
  withKey("test-key", () => {
    assert.equal(cloudUsable("gemma4:31b"), true);
    assert.equal(cloudUsable("gpt-oss:120b"), true);
    // Subscription-only on this key, and never worth a request.
    assert.equal(cloudUsable("glm-5.1"), false);
    assert.equal(cloudUsable("deepseek-v4-terminus"), false);
    assert.equal(cloudUsable("qwen3.5:397b"), false);
    // A caller that named no cloud model gets the local path, key or not.
    assert.equal(cloudUsable(undefined), false);
  });
});

test("the free-model list is the five that were probed", () => {
  assert.deepEqual([...CLOUD_MODELS].sort(), [
    "gemma4:31b",
    "gpt-oss:120b",
    "gpt-oss:20b",
    "nemotron-3-nano:30b",
    "nemotron-3-super",
  ]);
});

test("the key goes to ollama.com and nowhere else", () => {
  assert.equal(new URL(CLOUD_CHAT_URL).origin, "https://ollama.com");
  assert.equal(cloudHeaders(CLOUD_CHAT_URL, "secret").authorization, "Bearer secret");

  // Every near-miss a bug or a bad fixture could produce.
  for (const url of [
    "http://ollama.com/api/chat", // downgraded scheme: the key would cross the wire in clear
    "https://ollama.com.evil.example/api/chat",
    "https://evil.example/https://ollama.com/api/chat",
    "https://api.ollama.com/api/chat",
    "http://127.0.0.1:11434/api/chat", // the local server, which needs no key
    "not a url",
  ]) {
    assert.deepEqual(cloudHeaders(url, "secret"), {}, url);
  }
});

test("a subscription refusal is permanent, a wobble is not", () => {
  const subscription = parseCloudReply(
    200,
    JSON.stringify({ error: "this model requires a subscription to Ollama's cloud" }),
  );
  assert.equal(subscription.kind, "blocked");

  // A model refusal costs that model; a rejected key costs the whole endpoint.
  assert.deepEqual(
    [subscription.kind, subscription.kind === "blocked" ? subscription.scope : null],
    ["blocked", "model"],
  );
  const noModel = parseCloudReply(404, JSON.stringify({ error: "model not found" }));
  assert.equal(noModel.kind === "blocked" && noModel.scope, "model");
  const badKey = parseCloudReply(401, "");
  assert.equal(badKey.kind === "blocked" && badKey.scope, "key");
  assert.equal(parseCloudReply(403, "").kind, "blocked");

  assert.equal(parseCloudReply(429, JSON.stringify({ error: "rate limited" })).kind, "error");
  assert.equal(parseCloudReply(502, "<html>bad gateway</html>").kind, "error");
});

test("only a non-empty answer counts as an answer", () => {
  const good = parseCloudReply(200, JSON.stringify({ message: { content: '  {"urteil":"anders"} ' } }));
  assert.deepEqual(good, { kind: "text", text: '{"urteil":"anders"}' });

  // An empty completion is a refusal to answer, not an answer of "". The caller must fail
  // over rather than parse "" and quietly get its default verdict.
  assert.equal(parseCloudReply(200, JSON.stringify({ message: { content: "   " } })).kind, "error");
  assert.equal(parseCloudReply(200, JSON.stringify({ message: {} })).kind, "error");
  assert.equal(parseCloudReply(200, "{}").kind, "error");
});

test("a refusal never echoes the key back", () => {
  // The reason string is printed by `generate` and could end up in a log file.
  const reply = parseCloudReply(401, JSON.stringify({ error: "invalid api key: sk-abcdef" }));
  assert.equal(reply.kind, "blocked");
  assert.ok(!/sk-abcdef/.test(reply.kind === "blocked" ? reply.reason : ""));
});

test("a fenced JSON answer is unwrapped, and nothing else is touched", () => {
  // The cloud host does not enforce `format: "json"` the way the local one does; measured,
  // gemma4:31b fenced 86 answers out of 86.
  assert.equal(unfenceJson('```json\n{"urteil":"anders"}\n```'), '{"urteil":"anders"}');
  assert.equal(unfenceJson('```\n{"a":1}\n```'), '{"a":1}');
  assert.equal(unfenceJson('  ```JSON\n{"a":1}```  '), '{"a":1}');
  // Bare JSON, the local server's shape, is returned unchanged.
  assert.equal(unfenceJson('{"a":1}'), '{"a":1}');
  // A stray backtick is not a fence, and content is never cut.
  assert.equal(unfenceJson('{"a":"```"}'), '{"a":"```"}');
  assert.equal(unfenceJson('```json {"a":1}'), '```json {"a":1}');
});

test("stats start at zero and name no models", () => {
  const s = cloudStats();
  assert.equal(s.calls, 0);
  assert.equal(s.ok, 0);
  assert.equal(s.failedOver, 0);
  assert.equal(s.declined, 0);
  assert.deepEqual(s.blocked, []);
});

/**
 * The `photos-web` relevance gate is cloud-only: without a cloud judge it must write nothing
 * rather than run ungated or spend three hours on the local server. That refusal has to be
 * reachable with no Ollama running at all, which is what makes it testable here — a
 * `cloudOnly` call with no key must never reach `ollamaAvailable`.
 */
test("a cloud-only call with no key declines instead of running locally", async () => {
  const before = cloudStats().declined;
  const answer = await withKey(undefined, () =>
    generate("egal", { cloudModel: "gemma4:31b", cloudOnly: true }),
  );
  assert.equal(answer, null);
  assert.equal(cloudStats().declined, before + 1);
});
