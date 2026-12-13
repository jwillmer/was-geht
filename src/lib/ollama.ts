/**
 * Local model access, for the bulk tier of the work.
 *
 * Cost policy for this project, cheapest first. Work is pushed as far down as it will go,
 * and only what genuinely needs judgement reaches a paid model:
 *
 *   Tier 0  deterministic code      fetching, parsing, geocoding, routing, clustering,
 *                                   thresholding, scoring. No model. This is most of it.
 *   Tier 1  local embeddings        name matching, dedupe, mention resolution. Thousands
 *                                   of comparisons, no tokens, no network.
 *   Tier 2  local LLM (Ollama)      bulk German text: compressing a sourced paragraph,
 *                                   extracting place names from a page. Hundreds of calls,
 *                                   no marginal cost.
 *   Tier 3  Claude                  the final pass only: ambiguous merges, curation
 *                                   decisions, anything where being wrong is expensive.
 *
 * Tier 2 has two hosts — this machine, and `ollama.com` — and they are the SAME tier doing
 * the same job. See the cloud section below for when the second one is used at all.
 *
 * Everything here degrades gracefully: if Ollama is not running the pipeline continues and
 * simply leaves the affected fields null, which is a valid state by design (ADR 0002).
 */

const OLLAMA_URL = process.env.OLLAMA_URL ?? "http://127.0.0.1:11434";

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** German-capable general model for short, grounded text work. */
export const TEXT_MODEL = process.env.OLLAMA_TEXT_MODEL ?? "qwen3.5:9b";

/** Stronger multilingual embedder for page-length text. */
export const TEXT_EMBED_MODEL = process.env.OLLAMA_TEXT_EMBED_MODEL ?? "bge-m3";

// ---------------------------------------------------------------------------
// The cloud half of tier 2.
//
// Not a new tier. Same job, same prompts, same "a model may only judge text we fetched"
// rule — a different host. `ollama.com` runs the large open-weight models on hardware this
// laptop does not have, and the only thing that changes about the ladder is how long a call
// takes. Measured on the German place-disambiguation prompt that motivated this: 20.6 s on
// local `gemma4:12b`, 0.7 s on cloud `gemma4:31b`. Over the few hundred calls a page-level
// gate makes, that is the difference between a stage that runs and two hours nobody waits
// for.
//
// It is OPTIONAL in the strongest sense. With no `OLLAMA_CLOUD_KEY` in the environment
// nothing below ever runs and `generate` behaves exactly as it did before: same host, same
// model, same nulls. With a key, a caller may name a cloud model for a particular call and
// cloud is tried FIRST — and anything at all going wrong (a model this key may not use, a
// timeout, a 500, a malformed answer) falls back to the local server, and failing that
// returns null. The degradation property the rest of this file is built on is untouched;
// there is simply one more rung to fall off before the field goes null.
//
// LOCKING. `UPSTREAMS_OF` in `pipeline/run.ts` lists `ollama` as a shared upstream because
// the LOCAL server is one process holding one model at a time. That argument does not
// transfer to a cloud endpoint, which has no such constraint — but it does not need to be
// re-litigated either: any stage that can fail over to local may end up on the local server,
// so it must keep declaring `ollama`. No table change; the existing declaration is the
// conservative one and stays correct.
//
// A `cloudOnly` call is the exception, because it never falls back: it returns null instead.
// A stage whose ONLY model call is cloud-only therefore never touches the local server and
// does not declare `ollama` — `photos-web` is the one that does this. The exception belongs
// to the call, not to the stage: a stage that makes a cloud-only call and an ordinary one
// declares `ollama` for the ordinary one.
// ---------------------------------------------------------------------------

/**
 * The one address the key may ever be sent to.
 *
 * Deliberately a constant and deliberately NOT read from the environment: an
 * `OLLAMA_CLOUD_URL` override is one typo, or one careless test fixture, away from posting a
 * bearer token to somebody else's server. `cloudHeaders` checks the origin again anyway.
 */
const CLOUD_ORIGIN = "https://ollama.com";

/** Cloud speaks `/api/chat` with a message list, where the local server takes `/api/generate`. */
export const CLOUD_CHAT_URL = `${CLOUD_ORIGIN}/api/chat`;

/**
 * The cloud models this key may actually use, established by probing all nineteen.
 *
 * The other fourteen answer `{"error":"this model requires a subscription..."}`. The list is
 * here so the ordinary case costs no wasted request; `parseCloudReply` and `cloudBlocked`
 * below are what handle it going stale, because a hard-coded copy of somebody else's product
 * decisions certainly will.
 *
 * The `gpt-oss` pair REASON before they answer and ignore `think: false`, and the token
 * budget covers the reasoning as well as the reply — a `maxTokens` that is generous for
 * `gemma4:31b` truncates them to an empty answer, which then reads as a cloud failure and
 * costs a local call. Give them room, on the order of 600.
 */
export const CLOUD_MODELS: readonly string[] = [
  "gemma4:31b",
  "gpt-oss:120b",
  "gpt-oss:20b",
  "nemotron-3-nano:30b",
  "nemotron-3-super",
];

/** Read fresh each time rather than cached, so a process can be handed a key mid-life. */
const cloudKey = (): string | null => {
  const key = process.env.OLLAMA_CLOUD_KEY?.trim();
  return key ? key : null;
};

/**
 * Models this key was refused for at runtime, plus the whole-endpoint kill switch a 401 sets.
 *
 * Tried once, then never again this process: a subscription is not going to appear halfway
 * through a run, and re-asking is a request we owe nobody.
 */
const cloudBlocked = new Set<string>();
let cloudRefused = false;

const cloudCounters = { calls: 0, ok: 0, failedOver: 0, declined: 0 };

export type CloudStats = {
  /** HTTP requests actually made to `ollama.com`, retries included. */
  calls: number;
  /** ...of which came back with usable text. */
  ok: number;
  /** Calls that gave up on cloud and ran on the local server instead. */
  failedOver: number;
  /** `cloudOnly` calls that returned null rather than run on the local server. */
  declined: number;
  /** Models this key turned out not to have, discovered the only way there is. */
  blocked: string[];
};

/**
 * What the cloud tier did, for a stage to print at the end of its run.
 *
 * A failover is a real event with a real cost — it is the twenty-second path, not the
 * three-quarter-second one — and a stage that quietly took it would report the same numbers
 * as one that did not. So it is counted, and `generate` says so on stderr the first time it
 * happens for a model.
 *
 * A decline is the other half of the same honesty: a `cloudOnly` caller that got null did not
 * find nothing, it never asked. Those two look identical in an output count and must not look
 * identical here.
 */
export const cloudStats = (): CloudStats => ({
  ...cloudCounters,
  blocked: [...cloudBlocked].sort(),
});

/**
 * Is a cloud call for this model worth attempting? No network, no side effects.
 *
 * Every clause is a reason today's behaviour is preserved when the answer is no: no model
 * named by the caller, no key in the environment, a model outside the free set, or one this
 * key has already been refused.
 */
export function cloudUsable(model: string | undefined): boolean {
  return (
    model !== undefined &&
    !cloudRefused &&
    cloudKey() !== null &&
    CLOUD_MODELS.includes(model) &&
    !cloudBlocked.has(model)
  );
}

/**
 * Authorization for a cloud request, and the last line of defence on where the key goes.
 *
 * A URL that is not exactly the cloud origin gets no key at all — not a truncated one, not a
 * redacted one, none — and the caller sees an object with no `authorization` in it and
 * declines to send. Belt and braces over the constant above, because this is the one bug in
 * the file that could not be undone.
 */
export function cloudHeaders(url: string, key: string): Record<string, string> {
  let origin: string;
  try {
    origin = new URL(url).origin;
  } catch {
    return {};
  }
  if (origin !== CLOUD_ORIGIN) return {};
  return { "content-type": "application/json", authorization: `Bearer ${key}` };
}

/**
 * What the cloud API said, reduced to the three answers that change what happens next.
 *
 * `blocked` is permanent for this key and stops the model being tried again. `error` is
 * anything that might not be — a 429, a 502, a half-written body — and is worth one retry
 * before the call goes local.
 */
export type CloudReply =
  | { kind: "text"; text: string }
  /**
   * `scope` says how much to give up on. A model this key may not use costs that model;
   * a rejected key costs the whole endpoint, and re-asking with it several hundred more
   * times would be rude as well as pointless.
   */
  | { kind: "blocked"; scope: "key" | "model"; reason: string }
  | { kind: "error"; reason: string };

/** Errors that mean "not for you, ever", as opposed to "not right now". */
const PERMANENT_ERROR = /subscription|not found|does not exist|unknown model|try pulling/i;

export function parseCloudReply(status: number, body: string): CloudReply {
  if (status === 401 || status === 403) {
    return { kind: "blocked", scope: "key", reason: `key rejected (${status})` };
  }
  let json: unknown;
  try {
    json = JSON.parse(body);
  } catch {
    return { kind: "error", reason: `HTTP ${status}, unparseable body` };
  }
  const obj = (json ?? {}) as { error?: unknown; message?: { content?: unknown } };
  // Ollama reports a refusal as a plain `error` string, at HTTP 200 as readily as at 400.
  const error =
    typeof obj.error === "string"
      ? obj.error
      : typeof (obj.error as { message?: unknown } | undefined)?.message === "string"
        ? ((obj.error as { message: string }).message)
        : null;
  if (error) {
    return PERMANENT_ERROR.test(error)
      ? { kind: "blocked", scope: "model", reason: error.slice(0, 200) }
      : { kind: "error", reason: error.slice(0, 200) };
  }
  const text = obj.message?.content;
  if (typeof text !== "string" || text.trim() === "") {
    return { kind: "error", reason: `HTTP ${status}, no message content` };
  }
  return { kind: "text", text: text.trim() };
}

/**
 * Strip a Markdown code fence from an answer that was ASKED FOR as JSON.
 *
 * The local `/api/generate` enforces `format: "json"` in the sampler and hands back bare
 * JSON. The cloud `/api/chat` accepts the same field and does not enforce it: measured over
 * 86 calls on the place-disambiguation prompt, `gemma4:31b` wrapped every single answer in
 * ```` ```json ```` fences, and a caller doing `JSON.parse` on that gets a throw on all 86.
 *
 * A caller must not have to know which host answered — that is the whole claim being made by
 * calling these one tier — so the difference is flattened here, and only when JSON is what
 * was requested. Nothing else about the text is touched: a fence is removed, never content.
 */
export function unfenceJson(text: string): string {
  const fenced = /^```[a-zA-Z]*[ \t]*\r?\n([\s\S]*?)\r?\n?```$/.exec(text.trim());
  return (fenced ? fenced[1]! : text).trim();
}

/**
 * One cloud request at a time, with a gap between them.
 *
 * The same politeness the rest of the pipeline shows an upstream it does not pay for (see
 * `photos-web`'s four-second gap at Bing): this is a free tier on somebody else's GPUs, and
 * a burst of parallel requests is how a key stops working. Half a second still leaves the
 * cloud path more than an order of magnitude ahead of the local one, which is the entire
 * reason it exists.
 */
const CLOUD_GAP_MS = 500;
/** Short on purpose. Cloud is the fast path; if it is not fast, the local server is waiting. */
const CLOUD_TIMEOUT_MS = 60_000;
const CLOUD_RETRIES = 1;
const CLOUD_BACKOFF_MS = 2_000;

let cloudChain: Promise<void> = Promise.resolve();
let cloudLastAt = 0;

function cloudQueue<T>(fn: () => Promise<T>): Promise<T> {
  const run = cloudChain.then(async () => {
    const wait = CLOUD_GAP_MS - (Date.now() - cloudLastAt);
    if (wait > 0) await sleep(wait);
    try {
      return await fn();
    } finally {
      cloudLastAt = Date.now();
    }
  });
  cloudChain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

const warned = new Set<string>();
/** Loud once per model, silent thereafter: a run makes hundreds of these calls. */
function warnOnce(key: string, message: string): void {
  if (warned.has(key)) return;
  warned.add(key);
  console.warn(`  ollama cloud: ${message}`);
}

/**
 * One completion on `ollama.com`, or null to say "use the local server".
 *
 * Never throws. Every failure route ends at null, which is what makes this an optimisation
 * rather than a dependency.
 */
async function generateCloud(
  prompt: string,
  model: string,
  opts: GenerateOptions,
): Promise<string | null> {
  const key = cloudKey();
  if (!key) return null;
  const headers = cloudHeaders(CLOUD_CHAT_URL, key);
  if (!headers.authorization) return null;

  const body = JSON.stringify({
    model,
    stream: false,
    think: false,
    ...(opts.format ? { format: opts.format } : {}),
    messages: [
      ...(opts.system ? [{ role: "system" as const, content: opts.system }] : []),
      { role: "user" as const, content: prompt },
    ],
    options: {
      temperature: opts.temperature ?? 0.1,
      num_predict: opts.maxTokens ?? 300,
    },
  });

  for (let attempt = 0; attempt <= CLOUD_RETRIES; attempt++) {
    if (attempt > 0) await sleep(CLOUD_BACKOFF_MS * attempt);
    cloudCounters.calls++;
    const reply = await cloudQueue<CloudReply>(async () => {
      try {
        const res = await fetch(CLOUD_CHAT_URL, {
          method: "POST",
          headers,
          body,
          signal: AbortSignal.timeout(opts.timeoutMs ?? CLOUD_TIMEOUT_MS),
        });
        return parseCloudReply(res.status, await res.text());
      } catch (err) {
        // A network error carries the URL, never the header, so this is safe to print.
        return { kind: "error", reason: String(err).slice(0, 200) };
      }
    });

    if (reply.kind === "text") {
      cloudCounters.ok++;
      return opts.format === "json" ? unfenceJson(reply.text) : reply.text;
    }
    if (reply.kind === "blocked") {
      if (reply.scope === "key") cloudRefused = true;
      else cloudBlocked.add(model);
      warnOnce(`blocked:${model}`, `${model} unavailable on this key (${reply.reason})`);
      return null;
    }
    if (attempt === CLOUD_RETRIES) {
      warnOnce(`error:${model}`, `${model} failing, using the local server (${reply.reason})`);
    }
  }
  return null;
}

let availability: boolean | null = null;

export async function ollamaAvailable(): Promise<boolean> {
  if (availability !== null) return availability;
  try {
    const res = await fetch(`${OLLAMA_URL}/api/version`, {
      signal: AbortSignal.timeout(3000),
    });
    availability = res.ok;
  } catch {
    availability = false;
  }
  return availability;
}

export type GenerateOptions = {
  model?: string;
  system?: string;
  /**
   * Cloud model to try before the local one, for a call where latency is the whole problem.
   *
   * Opt-in per call and inert without `OLLAMA_CLOUD_KEY`: leave it unset and this function
   * is exactly what it was. It must name one of `CLOUD_MODELS`; anything else is ignored
   * rather than sent, so a typo costs a local call rather than a wasted request.
   */
  cloudModel?: string;
  /**
   * Refuse rather than fall back to the local server.
   *
   * For a call that is only worth making if it is FAST. The relevance gate in `photos-web`
   * makes one per candidate: on cloud that is twenty minutes on a full run and on the local
   * server it is three hours, so "quietly ran on the slow host" is not a degraded answer
   * there, it is a different stage. Null instead, and the caller declines — which for that
   * gate means no photograph, the correct outcome under ADR 0002.
   */
  cloudOnly?: boolean;
  /** Low by default: this is extraction and compression, not creative writing. */
  temperature?: number;
  maxTokens?: number;
  timeoutMs?: number;
  format?: "json";
};

/**
 * One completion. Returns null rather than throwing when no model is reachable.
 *
 * Cloud first when the caller named one and the key is present, the local server otherwise
 * or afterwards, and null only when both are out — which remains a valid outcome (ADR 0002).
 */
export async function generate(
  prompt: string,
  opts: GenerateOptions = {},
): Promise<string | null> {
  if (cloudUsable(opts.cloudModel)) {
    const cloud = await generateCloud(prompt, opts.cloudModel!, opts);
    if (cloud !== null) return cloud;
    if (opts.cloudOnly) {
      cloudCounters.declined++;
      return null;
    }
    cloudCounters.failedOver++;
  } else if (opts.cloudOnly && opts.cloudModel !== undefined) {
    // No key, or not a model this key has: a cloud-only caller gets nothing rather than the
    // local server. Counted, because "the gate did not run" must never look like "the gate
    // found nothing".
    cloudCounters.declined++;
    return null;
  }

  if (!(await ollamaAvailable())) return null;

  try {
    const res = await fetch(`${OLLAMA_URL}/api/generate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      signal: AbortSignal.timeout(opts.timeoutMs ?? 120_000),
      body: JSON.stringify({
        model: opts.model ?? TEXT_MODEL,
        prompt,
        ...(opts.system ? { system: opts.system } : {}),
        ...(opts.format ? { format: opts.format } : {}),
        stream: false,
        think: false,
        options: {
          temperature: opts.temperature ?? 0.1,
          num_predict: opts.maxTokens ?? 300,
        },
      }),
    });
    if (!res.ok) return null;
    const body = (await res.json()) as { response?: string };
    return body.response?.trim() ?? null;
  } catch {
    return null;
  }
}

/** Embeddings for a batch of strings. Empty array when Ollama is unavailable. */
export async function embed(
  inputs: string[],
  model: string = TEXT_EMBED_MODEL,
): Promise<number[][]> {
  if (inputs.length === 0) return [];
  if (!(await ollamaAvailable())) return [];

  try {
    const res = await fetch(`${OLLAMA_URL}/api/embed`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      signal: AbortSignal.timeout(120_000),
      body: JSON.stringify({ model, input: inputs }),
    });
    if (!res.ok) return [];
    const body = (await res.json()) as { embeddings?: number[][] };
    return body.embeddings ?? [];
  } catch {
    return [];
  }
}

export function cosine(a: number[], b: number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const x = a[i]!;
    const y = b[i]!;
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}
