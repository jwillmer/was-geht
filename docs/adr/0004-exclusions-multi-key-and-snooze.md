# 4. Exclusions: multi-key with auto-derivation, and snooze kept separate

Date: 2026-08-30
Status: Accepted

## Context

Harvest runs repeatedly. Each run re-queries OpenStreetMap, Wikidata and the state registers, re-runs
the web mining fan-out across every municipality in the isochrone, and re-clusters the result. Work
already done — deciding a spot is not an outing, that a ruin is fenced off, that a search query
returns nothing but SEO filler — must not be redone. Both the human's attention and the pipeline's
fetching are costs worth protecting.

The naive approach, a `status = 'rejected'` flag on the row, fails in a specific and quiet way: the
thing comes back under a different identity. OpenStreetMap objects are retagged and change id. A blog
that mentioned the place goes away and a different one appears. Clustering shifts a centroid and
mints a new candidate. The flag sits on a row nobody looks up again, and the same spot is
investigated a second time.

It also covers the wrong scope. Search queries already run and URLs already found useless are the
same class of waste, and neither is a row.

Separately, the phone interface needs a fast dismissal gesture. Treating that gesture as a permanent
rejection would be actively destructive: a flick of the thumb on a restless Saturday morning almost
always means *not today*, and if it wrote permanent exclusions the family would gradually erase the
six hundred spots the whole system exists to find.

## Decision

A single `exclusion` table keyed by `(kind, key)`, where kind spans `osm_id`, `wikidata_id`, `url`,
`search_query`, `anchor_poi` and `geohash+normalized_name`. The last of these is what survives
identity churn, since a place's position and name are stable when its ids are not.

One `discard(...)` call **auto-derives and writes every applicable key** for that thing. Robustness
therefore never depends on the caller reasoning about keying correctly.

Each row carries a reason and whether it is permanent. Hard reasons — `not_an_outing`,
`dull_for_kids`, `no_public_access` — never reopen. Soft reasons — `gone`, `too_far`,
`unverifiable` — may reopen when genuinely new evidence appears.

Exclusions are checked at the top of every pipeline stage, before any spend: before geocoding, before
fetching, before summarising.

**Snooze is a separate mechanism, not a weak exclusion.** Hiding an outing for a few weeks because it
is not right today is reversible, cheap, and never touches the exclusion table. Permanently
discarding a place is a deliberate act with a reason attached, and the interface is required to make
it take more than one gesture.

## Alternatives considered

**A `status` flag on the rows.** Nothing to maintain and trivially simple. Rejected: it covers only
things that already became rows, so URLs and queries escape it entirely, and it does not survive id
churn, which is the failure it most needs to prevent.

**Per-stage discard lists**, each with its own natural key. Rejected: three things to keep in sync,
and a discard made during curation does not stop the harvester proposing it again.

## Consequences

Exclusion checks appear throughout the pipeline rather than in one place, and discarding writes
several rows for one decision, so the table grows faster than the number of decisions taken. Both are
accepted.

Read tools filter exclusions server-side so discarded items never enter Claude's context at all, and
an explicit batch check is also available for pruning a list of names before investigating them. A
`why_excluded` lookup answers "wasn't there a ruin near here?" without loading the list.

**The mechanism looks over-engineered until it is simplified away.** Reducing it to a status flag
restores the duplicate-investigation problem invisibly: nothing errors, the pipeline simply starts
wasting attention again, and the loss is only noticeable to whoever is doing the reviewing. Likewise,
collapsing snooze into exclusion to "simplify the model" would let a tired Saturday morning
permanently delete places the family would have loved in a different season, or two years later.
