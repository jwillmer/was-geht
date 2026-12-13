import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { HOUSEHOLD_USER_ID, openDb } from "../db/index.ts";
import {
  addVisit,
  getOuting,
  listOutings,
  metadata,
  snooze,
  type OutingSummary,
} from "../core/outings.ts";
import { discard, filterExcluded, whyExcluded, type Reason } from "../pipeline/exclusions.ts";
import { normalizeName } from "../lib/geo.ts";

/**
 * Curation interface. This is how the family edits the database — by talking to Claude on
 * the laptop rather than through an admin UI.
 *
 * Context economy is a design constraint here, not an optimisation (see CONTEXT.md).
 * Every tool returns pre-digested, batched, decision-ready output; exclusions are filtered
 * server-side so discarded things never enter the conversation at all; and nothing here
 * makes the model fetch a list in order to filter it.
 *
 * IT ACTS FOR THE HOUSEHOLD. There is no browser here and nobody to log in, so every read and
 * write is scoped to `HOUSEHOLD_USER_ID` — the account migration 0023 put the whole existing
 * database onto and that the first Google sign-in adopts. `discard_outing` writes an unowned
 * exclusion for the same reason the owner's does through the API: curation from the laptop is
 * the corpus deciding, not one account having an opinion.
 */

const db = openDb();
const server = new McpServer({ name: "was-geht", version: "0.1.0" });

/** One line per outing. Deliberately terse: reviewing hundreds must stay affordable. */
function digest(o: OutingSummary): string {
  const bits = [
    `#${o.id}`,
    o.name,
    o.drive_minutes === null ? "??min" : `${o.drive_minutes}min`,
    o.payoff.length ? o.payoff.join("+") : "LOOK-ONLY",
  ];
  if (o.endorsement > 0) bits.push(`e${o.endorsement}`);
  if (o.gem_candidate) bits.push("GEM");
  if (o.visits > 0) bits.push(`visited×${o.visits}${o.avg_rating ? ` (${o.avg_rating})` : ""}`);
  if (!o.image) bits.push("no-photo");
  return bits.join(" · ");
}

const text = (s: string) => ({ content: [{ type: "text" as const, text: s }] });

server.registerTool(
  "search_outings",
  {
    title: "Search outings",
    description:
      "Find outings by drive time, payoff, novelty or name. Returns one compact line each. " +
      "Discarded outings are filtered out server-side and never appear.",
    inputSchema: {
      maxDriveMinutes: z.number().optional().describe("default 60"),
      payoff: z
        .array(z.string())
        .optional()
        .describe(
          "klettern, wasser, tiere, hoehle, aussicht, rutschen, feuer, buddeln, verstecken, " +
            "spielen, technik",
        ),
      unvisitedOnly: z.boolean().optional(),
      includeLookAtOnly: z.boolean().optional(),
      q: z.string().optional().describe("name substring"),
      limit: z.number().optional().describe("default 25"),
    },
  },
  async (args) => {
    const rows = listOutings(db, HOUSEHOLD_USER_ID, {
      maxDriveMinutes: args.maxDriveMinutes ?? 60,
      ...(args.payoff ? { payoff: args.payoff } : {}),
      unvisitedOnly: args.unvisitedOnly ?? false,
      includeLookAtOnly: args.includeLookAtOnly ?? false,
      ...(args.q ? { q: args.q } : {}),
      limit: args.limit ?? 25,
    });
    if (rows.length === 0) return text("no matches");
    return text(rows.map(digest).join("\n"));
  },
);

server.registerTool(
  "get_outing",
  {
    title: "Outing detail",
    description: "Everything known about one outing, including which facts are still unknown.",
    inputSchema: { idOrSlug: z.union([z.number(), z.string()]) },
  },
  async ({ idOrSlug }) => {
    const o = getOuting(db, HOUSEHOLD_USER_ID, idOrSlug);
    if (!o) return text("no such outing");

    const unknown = Object.entries(o.facts ?? {})
      .filter(([k, v]) => k !== "outing_id" && (v === null || v === undefined))
      .map(([k]) => k);

    return text(
      [
        `${o.name} (#${o.id}, ${o.slug})`,
        o.summary ?? "(no summary yet)",
        `drive ${o.drive_minutes ?? "?"} min · ring ${o.proximity_ring ?? "?"} · endorsement ${o.endorsement}`,
        `payoff: ${o.payoff.join(", ") || "none — look-at-only"}`,
        `visits: ${o.visits}${o.avg_rating ? ` avg ${o.avg_rating}` : ""}`,
        `nearby: ${o.features.map((f) => `${f.kind}${f.distance_m ? ` ${f.distance_m}m` : ""}`).join(", ") || "none harvested"}`,
        `images: ${o.images.map((i) => i.tier).join(", ") || "none"}`,
        `sources: ${o.sources.map((s) => s.url ?? s.source_kind).slice(0, 6).join(" ") || "none"}`,
        `unknown facts (${unknown.length}): ${unknown.join(", ") || "none"}`,
        o.fallback ? `fallback: ${o.fallback.name}` : "fallback: none yet (nothing visited nearby)",
      ].join("\n"),
    );
  },
);

server.registerTool(
  "log_visit",
  {
    title: "Log a visit",
    description:
      "Record that the family went. The highest-trust data in the system — never written by any " +
      "automated process, and it is what makes the ranking smarter over time.",
    inputSchema: {
      outingId: z.number(),
      rating: z.number().min(1).max(5).optional(),
      visitedOn: z.string().optional().describe("YYYY-MM-DD, defaults to today"),
      kidsAges: z.array(z.number()).optional(),
      weather: z.string().optional(),
      note: z.string().optional(),
    },
  },
  async (args) => {
    const o = getOuting(db, HOUSEHOLD_USER_ID, args.outingId);
    if (!o) return text("no such outing");
    const id = addVisit(db, HOUSEHOLD_USER_ID, {
      outingId: args.outingId,
      ...(args.visitedOn ? { visitedOn: args.visitedOn } : {}),
      rating: args.rating ?? null,
      kidsAges: args.kidsAges ?? null,
      weather: args.weather ?? null,
      note: args.note ?? null,
    });
    return text(`logged visit ${id} to ${o.name}`);
  },
);

server.registerTool(
  "snooze_outing",
  {
    title: "Snooze (not today)",
    description:
      "Hide an outing for a while. Reversible, and NOT a discard — use this whenever the reason " +
      "is timing, weather or mood rather than the place being bad.",
    inputSchema: {
      outingId: z.number(),
      days: z.number().optional().describe("default 60"),
      reason: z.string().optional(),
    },
  },
  async (args) => {
    const until = snooze(db, HOUSEHOLD_USER_ID, args.outingId, args.days ?? 60, args.reason);
    return text(`snoozed until ${until.slice(0, 10)}`);
  },
);

server.registerTool(
  "discard_outing",
  {
    title: "Discard permanently",
    description:
      "Never propose this again. Writes every derived key so it cannot come back under a new " +
      "upstream id. Prefer snooze_outing unless the place itself is genuinely wrong for the family.",
    inputSchema: {
      outingId: z.number(),
      reason: z
        .enum([
          "not_an_outing",
          "dull_for_kids",
          "no_public_access",
          "gone",
          "too_far",
          "unverifiable",
        ])
        .describe("the first three are permanent and never reopen"),
      note: z.string().optional(),
    },
  },
  async (args) => {
    const o = getOuting(db, HOUSEHOLD_USER_ID, args.outingId);
    if (!o) return text("no such outing");
    const result = discard(
      db,
      { lat: o.lat, lon: o.lon, name: o.name },
      args.reason as Reason,
      { ...(args.note ? { note: args.note } : {}), decidedBy: "human" },
    );
    db.prepare("UPDATE outing SET status = 'rejected', updated_at = ? WHERE id = ?").run(
      new Date().toISOString(),
      args.outingId,
    );
    return text(`discarded ${o.name}: ${args.reason}, ${result.keysWritten} keys written`);
  },
);

server.registerTool(
  "check_excluded",
  {
    title: "Prune a list of names",
    description:
      "Given candidate place names, return only those already discarded — so a list can be pruned " +
      "before spending any effort investigating it.",
    inputSchema: {
      names: z.array(z.string()),
      urls: z.array(z.string()).optional(),
    },
  },
  async ({ names, urls }) => {
    const keys = [
      ...names.map((n) => ({ kind: "geohash_name" as const, key: normalizeName(n) })),
      ...(urls ?? []).map((u) => ({ kind: "url" as const, key: u })),
    ];
    const hits = filterExcluded(db, keys);
    if (hits.size === 0) return text("none of these are excluded");
    return text([...hits].join("\n"));
  },
);

server.registerTool(
  "why_excluded",
  {
    title: "Why is this missing?",
    description:
      "Explain why something never shows up, without putting the discard list into context.",
    inputSchema: { name: z.string().optional(), url: z.string().optional() },
  },
  async ({ name, url }) => {
    const keys = [
      ...(name ? [{ kind: "geohash_name" as const, key: normalizeName(name) }] : []),
      ...(url ? [{ kind: "url" as const, key: url }] : []),
    ];
    const rows = whyExcluded(db, keys);
    if (rows.length === 0) return text("not excluded — if it is missing, it was never harvested");
    return text(
      rows
        .map(
          (r) =>
            `${r.key_kind}=${r.key}: ${r.reason}${r.permanent ? " (permanent)" : ""} ` +
            `by ${r.decided_by} on ${r.decided_at.slice(0, 10)}${r.note ? ` — ${r.note}` : ""}`,
        )
        .join("\n"),
    );
  },
);

server.registerTool(
  "database_status",
  {
    title: "What is in the database",
    description: "Counts by ring, payoff coverage, visits, and how much is still unexplored.",
    inputSchema: {},
  },
  async () => {
    const m = metadata(db, HOUSEHOLD_USER_ID);
    const payoffTags = m.tags.filter((t) => t.kind === "payoff" && t.count > 0);
    return text(
      [
        `${m.totals.outings} outings within an hour · ${m.totals.withPayoff} with a payoff · ` +
          `${m.totals.visited} visited · ${m.totals.gems} gem candidates`,
        `rings: ${m.rings.map((r) => `${r.ring}min=${r.count}`).join(" ")}`,
        `payoff: ${payoffTags.map((t) => `${t.key}=${t.count}`).join(" ")}`,
      ].join("\n"),
    );
  },
);

await server.connect(new StdioServerTransport());
