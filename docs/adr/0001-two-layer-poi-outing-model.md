# 1. Two-layer model: raw POIs and curated outings

Date: 2026-08-30
Status: Accepted

## Context

was-geht finds outdoor activities for children aged 3–10 within a one-hour drive of Eningen unter
Achalm. The harvest sources — OpenStreetMap via Overpass, Wikidata, the LGRB Geotop-Kataster, LUBW
registers — return points of interest, and they return a great many of them. A one-hour drive
isochrone from Eningen covers Stuttgart, Ulm and the edge of the Black Forest; a naive playground
query alone yields several thousand results, almost all of them village swing sets that nobody would
drive forty minutes to reach.

The unit a family actually cares about is not a point. It is a bounded thing worth driving to, done
from one car park, that fills an afternoon: park here, walk to the ruin, the stream is on the way
back, there are toilets at the car park. The Uracher Wasserfall is one such thing, and OSM represents
it as a waterfall node, a car park node, a playground node, a Gasthof node and a hiking way.

## Decision

Two tables, two distinct lifecycles.

`poi` holds raw harvested points, keyed idempotently by source and external id. It is large
(thousands of rows), cheap, re-syncable, and **never published to the site**.

`outing` holds the curated entity the product is about. Outings are produced by clustering POIs:
first from anchors — POI types that alone justify the drive, such as ruins, caves, waterfalls,
observation towers, wildlife enclosures, themed trails — taking every POI within roughly one
kilometre's walk; and second by a density pass over the anchorless remainder, which surfaces dense
forest clusters for human review. POIs that do not become an outing remain attached to nearby outings
as supporting features carrying their distance: toilets 80 m, Einkehr 300 m, fire pit 150 m.

## Alternatives considered

**One table, POI-first, filtered at query time.** Every harvested thing becomes an activity row with
a `kind`, and the interface hides the noise. Rejected: curation then runs against four thousand rows
instead of six hundred candidates, the map degrades into undifferentiated dots, and the question that
actually matters — *is this worth forty minutes in the car* — is not representable at all.

**Outings only, with no raw layer.** Harvest straight into curated outings and discard the rest.
Rejected: it throws away the supporting data that decides a trip for a family with a small child,
and every re-sync has to re-derive everything from scratch with no stable identity to match against.

## Consequences

A clustering step exists between harvest and curation, and it needs tuning (radius, anchor
taxonomy, density weights). The anchor list is hand-maintained and will drift from reality.

In exchange the noise problem is solved structurally rather than by heuristics: a village playground
is not an anchor and forms no cluster, so it never reaches a human at all. The density pass is also
the only mechanism in the system that can discover a good outing whose individual parts are each
unremarkable — a forest playground with a fire pit and a stream, which no register flags and no
website mentions. That is the product's central promise, and it exists only because the raw layer is
retained.

Anyone reading the schema will find thousands of rows that the site never displays. That is
deliberate. They are the evidence base, not content.
