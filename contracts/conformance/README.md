# Conformance: the Python reference and this engine

`cases.ts` says what both engines must do; a driver per engine maps it onto that engine's HTTP API. Cases see only
responses and events, never tables. The reference wins: a case goes in only once it passes there.

- This engine: `engine/test/conformance.test.ts`, part of `pnpm test` and `pnpm test:pg`.
- Reference (lgas, contracts 0.31.0): run a seeded core (a campaign, rule set, API keys, a member with a chat
  identity, a calendar for `repair`), then
  `CONFORMANCE_LGAS=target.json pnpm exec vitest run contracts/conformance`, where `target.json` is
  `{"url","key","relayKey","campaignId"}`. The seeding scripts are not in this repo yet.

## Known differences

| Difference | Reference | Here | State |
|---|---|---|---|
| New-lead events | `lead.created`, `lead.qualified` | `lead.received`, `lead.scored`, `lead.routed` | Decided 2026-12-22: keep the names here. This departs from plan §9 ("event names do not change"), so anything that subscribes to `lead.created` or `lead.qualified` must be updated when it moves over. |
| `score` with no service area given | no area limit | `hvac@1` and `plumbing@1` fall back to example ZIPs, so most leads are rejected as out of area | Open. The golden tests rely on the default. |
| One score tie (`google_lsa`, budget 50000, "gas leak", returning, age 0) | 57 | 58 | Floating-point rounding at .5, like the two ties in `kernel/src/golden.test.ts`. |

## Not covered

- The engine's intake scores with the campaign's point rules (`decideLead`), not the kernel's weighted `qualify()`.
  Scores, tiers and breakdowns from intake are therefore not comparable and no case compares them.
- Proposals, sequences, replies and SMS opt-out, escalations, unsubscribe, outcomes, privacy, and the plumbing pack
  have no case yet.
- Dropped from the port, so no case: voice, CRM pipelines, admin commands.
