# 3. Self-hosted container, superseding the static-export design

Date: 2026-08-30
Status: Accepted — supersedes an earlier static-export decision made the same day. The part about
accounts ("no user accounts, no login") no longer holds: sign-in, households and guests came
later, see [ADR 0006](0006-public-guest-mode-and-open-data.md).

## Context

was-geht was originally designed as a static site. SQLite would be the source of truth in git, a
build step would export the dataset to roughly 200 KB of JSON, and the result would deploy to free
static hosting with no server, no authentication and no operational burden. The only writer would be
Claude via an MCP server on the laptop. This was the right shape for the requirements as they stood:
a read-only browsing tool for a single household.

Two requirements then arrived that the design could not absorb.

The family wants to **rate places and dismiss them from the phone** — and a swipe-to-dismiss card
interface, which is what makes a group decision possible around one handset, is inherently a write
mechanic. Separately, **both parents use it**, so a place dismissed on one phone must be dismissed on
the other; per-device state would mean the family silently disagreeing with itself.

Working within the static constraint produced an increasingly elaborate design: browser storage as an
optimistic local cache, a Cloudflare Worker with D1 as an append-only write endpoint, a shared
secret, background sync, and a drain step on the laptop to fold events back into SQLite. That is a
distributed system with an eventual-consistency problem, built to preserve a constraint whose only
justification was avoiding a server.

The constraint then dissolved: the household can host a Docker container locally.

## Decision

The application is a Docker container running on the family's own machine, serving both the API and
the web interface over a single SQLite database in a mounted volume. Writes from the phone land
directly.

Three writers share that database: the pipeline scripts, Claude through the MCP server, and the
family through the phone UI. There are no user accounts, no login and no multi-tenancy; everyone who
can reach the app is trusted.

## Alternatives considered

**Local-first with background sync to a minimal write endpoint.** Preserved static hosting and worked
offline by construction. Rejected once local hosting became available: it solved a problem that no
longer existed, at the cost of a sync protocol, a deploy target, a shared secret and a class of
merge bugs.

**Browser storage only, never leaving the device.** Zero infrastructure. Rejected because the two
phones never converge, clearing site data destroys years of ratings, and none of it reaches the
database — so the ranking can never learn from what the family actually liked.

## Consequences

There is now an operational surface where there was none: a container to run, a volume to back up, a
database that is no longer a file in git. Backups matter, because visit history is irreplaceable.

The primary decision happens at home on wifi, so home hosting serves the main flow directly. Use out
in the field needs remote access — a tunnel or a mesh VPN — and mobile coverage on the Schwäbische
Alb is patchy in exactly the places the app is most wanted. Degrading gracefully without a connection,
and not losing a rating typed with no signal, remain worth designing for, but as progressive
enhancement rather than as the architecture.

Adding a real API also makes several previously awkward features cheap: shared collections and
favourites, "we went here" recorded on the spot, and any future feature needing shared mutable state.

**This ADR exists mainly to record the reversal.** The static plus Worker plus local-first design was
worked out in some detail before being abandoned. Without this note, someone will rediscover that
line of reasoning and rebuild it.
