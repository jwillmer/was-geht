# was-geht

A phone-first web app for finding unpromoted outdoor things to do with small children, within an
hour of Eningen unter Achalm. Public at <https://wohin.jwillmer.de>, self-hosted in Docker. This
repository is public too: no real names, addresses, household data or server details in code,
tests, docs or commit messages. Use the example household (Emma, Ben, Paul).

**Read before proposing work:**

- `docs/findings.md` — what we already tried, measured and killed. Read it first; it is short
  on purpose, and it will stop you re-deriving decisions or re-probing dead hosts.
- `docs/design-brief.md` — what the app is for and who it is for.
- `docs/adr/` — the decisions that shape everything else. ADR 0002 (evidence-only
  enrichment) is the one that gets violated most: NULL is a correct value, and a rule that
  cannot tell two cases apart must decline both.
- `docs/pipeline.md` — the stages, in the order they run.
- `docs/open-issues.md` — what a four-agent review found on 2026-09-02 and nobody has fixed yet,
  with the evidence. Read it before proposing work, for the same reason as findings.md: several
  of the obvious ideas are already in there with a measurement attached.

**The three rules that outrank convenience:**

1. **Dud tolerance is low.** A card that sends the family forty minutes to the wrong place is
   worse than no card. Missing data is fine; confidently wrong data is not.
2. **The pipeline never overwrites a `human` field layer.**
3. **A model may find or process. It may never assert.** Code verifies; model output is a
   hypothesis, never the evidence.

**Measure before you ship.** Every number in `docs/findings.md` came from a run against the
real corpus, and several plausible ideas died that way. Killing an idea cheaply is a good
result — report it as one.
