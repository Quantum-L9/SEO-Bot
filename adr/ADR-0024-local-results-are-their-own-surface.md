<!-- L9_META: layer=architecture, role=local_visibility_adr, status=accepted, version=1.0.0 -->
# ADR-0024: Local Results Are a Surface of Their Own

## Status
Accepted by the operator on 2026-12-24, with the plan of campaign WB-SEO-LOCAL-INTELLIGENCE-01. It amends no earlier ADR.

## Date
2026-12-24

## Context
A local search shows a pack of businesses above the organic results, and Google Maps lists more. The organic pages the bot already buys contain the pack, but the parser threw it away. Neither is an organic ranking: a business can lead the pack and be missing below it.

## Decision
1. **Local results have their own table,** `local_visibility`. `serp_rankings` stays organic, so no report, alert, experiment or benchmark can mix them.
2. **The pack is read from the organic page already paid for.** It adds no call.
3. **Maps is a separate paid search and is off.** `SERP_MAPS_KEYWORDS_PER_RUN` is 0 until the operator sets it. Lookups rotate, are reserved on the client's ledger, and are skipped when the market is a whole country.
4. **Four outcomes are stored:** `ranked` with a position, `absent`, `not_shown` (Google showed no pack) and `unconfirmed`. A surface that was not read, or only partly read, gets no row: a missing row means not observed.
5. **The client is recognised by its website.** A listing that shares only the name is `unconfirmed`: not a ranking, and not an absence.
6. **Every row names its search market** (ADR-0023). Paid placements are not positions and are left out. Phone numbers and addresses of other businesses are not stored.

## Rationale
- A pack position averaged with organic positions would describe neither.
- A false absence would propose work for a business that is already there.

## Consequences
- A client whose listing carries no website, or another one, reads `unconfirmed` until its listing names its site. SEO-Bot is not told the client's phone number, so it cannot confirm by phone.
- The volume of rows follows the ranking checks: one per check.

## Alternatives Considered
- **A `surface` column on `serp_rankings`.** Rejected: every existing reader would have to remember to filter it.
- **Turning Maps on for local clients.** Rejected: it is new spend, and only the operator authorizes that.
- **Counting a name match as a ranking.** Rejected: franchises and namesakes share names.

## Validation/Evidence
- `tests/services/local-results.test.ts`, `tests/modules/scheduled-dataforseo-spend.test.ts`
- `tests/live/local-visibility.live.test.ts` on real Postgres
- No live provider call was made. The item shapes come from DataForSEO's documentation.

## Related Artifacts
- `drizzle/0010_local_visibility.sql`
- `src/services/local-results.ts`, `src/modules/serp-intelligence/local-visibility.ts`

## Open Questions
- Google Business Profile measurement: the bot has no integration with it.
