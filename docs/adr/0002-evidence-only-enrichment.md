# 2. Evidence-only enrichment: never fabricate a fact

Date: 2026-08-30
Status: Accepted

**If you read only one ADR in this repository, read this one.** It forbids something that will look,
to a future maintainer, like an obvious improvement.

## Context

Each outing carries a set of facts that decide whether a family goes: minimum and maximum sensible
ages, how long to allow, whether a pushchair works, whether there are toilets or a changing table,
shade, cost, opening hours, season.

Almost none of this is stated by any source. OpenStreetMap rarely tags it. The state registers never
do. And for the spots that justify this product — the unpromoted forest playgrounds, the unnamed
ruins, the density-found clusters with no web presence at all — there is no source in existence to
consult, because nobody has ever written about them.

A language model asked to fill these fields will not refuse. It will produce "suitable for ages 4–8,
about two hours, pushchair-friendly" for a place it knows nothing about, and that output is
indistinguishable in the database from a fact someone actually verified.

## Decision

The pipeline never guesses a fact. Three things, and only three, may be written automatically:

1. **Computed facts**, derived from geometry and routing: walking distance, ascent, distance from the
   car park, driving time. These are calculated, not inferred.
2. **Asserted facts**, copied from a source that actually states them, always with the source
   recorded.
3. **A summary**, of one or two sentences, written in our own words but strictly grounded in what
   sources assert.

Everything else stays NULL until a source asserts it or the family goes there and finds out. The
interface states plainly that nobody has checked, rather than hiding the gap.

Kid-suitability is approached from a different direction entirely, through signals that are evidence
rather than inference: **payoff** tags for what a child can physically do at a place, derived from
source tags and geometry; and **endorsement**, derived from how many independent, family-focused
sources mention the place. Both are traceable to something real.

## Alternatives considered

**A full research pass per candidate**, filling every field with citations and a confidence score.
Rejected on two grounds. It is expensive enough per row that breadth collapses from roughly six
hundred outings to two hundred, which directly contradicts the goal of discovery. And for the
unpromoted spots there is nothing to research, so the agent either leaves the fields NULL anyway or
quietly invents them — the failure mode being avoided.

**A tiered approach**: deep research for the fifty places with real web presence, evidence-only for
the rest. Rejected because it spends the expensive effort precisely on the places the family already
knows about, which are the least valuable rows in a discovery tool, while adding a second code path.

## Consequences

A typical outing has roughly four known facts and eight unknown ones, and the ratio improves only
slowly, one visit at a time. Filtering by pushchair-suitability or age is therefore weak in the early
years and strengthens as visits accumulate. This was accepted deliberately.

The design brief treats "nobody has checked this yet" as a legitimate, even interesting state to
present, rather than a defect.

**The failure mode this exists to prevent:** someone — very plausibly an AI agent asked to "improve
data quality" or "fill in the missing fields" — looks at hundreds of NULL columns, reads them as
unfinished work, and runs a model over them. The database would then contain confident, plausible,
unverifiable claims that cannot afterwards be told apart from verified ones, and the only fix is to
discard everything and start again. The NULLs are not a backlog. They are the correct value.

## Note (2026-11-26): "Für alle" for events

An event whose title names a kind that is open to everyone — a Weihnachtsmarkt, a Martinsumzug, a
village fest — is marked `family_ok = 2` ("open") and shown as **"Für alle"**, never as an
acceptance. This stays inside the decision above: the verdict asserts only what the title states
(what kind of event it is), not an audience or an age nobody published, and the card labels it
apart from events whose source names children. Every refusal still wins, and an open verdict
never replaces an accepted or refused one. Rule and measurement: `src/pipeline/event-family.ts`
(`OPEN_KINDS`) and `docs/findings.md`.
