<!-- L9_META: layer=architecture, role=ranking_market_adr, status=accepted, version=1.0.0 -->
# ADR-0023: Every Ranking Observation Names Its Search Market

## Status
Accepted by the operator on 2026-12-24, with the plan of campaign WB-SEO-LOCAL-INTELLIGENCE-01. It amends no earlier ADR.

## Date
2026-12-24

## Context
Every scheduled ranking was read as United States, English, desktop, whatever market the client serves: `getRankings` defaulted the location and no caller passed one. Nothing stored where a position was read. A roofer in Charlotte was measured against the whole country, and measuring a second place would have mixed both into one history: previous positions, drop alerts, averages, reports, experiments and benchmarks matched rows by client and keyword only. The unique index of `mv_weekly_keyword_movements` would have made its refresh fail.

## Decision
1. **A market is a location, a language and a device.** `searchMarketKey` in `@quantum-l9/bot-interop` is its only identity. `getRankings` requires a market and returns the one it measured.
2. **Rows with different market keys are different series.** Nothing compares, averages or alerts across them.
3. **The market comes from the declared geography** (`src/services/search-markets.ts`): a local business is measured in its city, a regional or state-based one in its primary state, a national or remote-first one in its country. A client registered without a geography uses its registered state, else the United States.
4. **An unresolvable market fails the job** with `SEARCH_MARKET_UNRESOLVED` before any paid call. It never becomes the United States.
5. **Other declared markets are measured in rotation, at no extra cost.** A run makes as many checks as before: one per keyword, up to `SERP_MAX_KEYWORDS_PER_RUN`. For a client with further markets, a quarter of them goes to those. A client with a single check per run gives it to them every fourth day. Competitor analysis and the rank-origin monitor stay in the primary market.
6. **Headline figures describe one market,** the client's current primary one: the market of its latest check made as primary. After a change of market the earlier series stays the headline until the new market has been measured. Other markets are listed beside it.
7. **A row without a market key is United States, English, desktop.** The full history of `main` has one writer of `serp_rankings`, and every version of its request sent exactly that. Old rows are not rewritten; readers apply the default.
8. **A domain listed twice has the position of its best listing.** Before, the last listing won.

## Rationale
- A position means nothing without the place it was read in.
- Storing the key on the row keeps history readable when a client's geography changes.
- A nullable column with a proven default avoids rewriting historical evidence.

## Consequences
- A client whose market changes from the country to a state or city starts a new series. Its first report shows no week-over-week change, and an experiment open across the change ends `inconclusive`.
- The more markets a client declares, the longer each one waits for its next check. Raising coverage means more paid calls and is the operator's decision.
- For a client listed twice in one result, the first check after this change can show a better position than the last one before it.
- `policy-state.ts` and the link-building velocity check need no change: they compare a row's position with its own previous position, which is now always from the same market.

## Alternatives Considered
- **Rewriting old rows with a market key.** Rejected: the default is proven, and a rewrite changes stored evidence for nothing.
- **Checking every keyword in every market on each run.** Rejected: nine states would cost nine times as much.
- **Falling back to the United States when a place is unknown.** Rejected: that is the defect.

## Validation/Evidence
- `tests/services/search-markets.test.ts`, `tests/modules/scheduled-dataforseo-spend.test.ts`, `tests/reporting/outcome-report.test.ts`
- `tests/live/ranking-markets.live.test.ts` on real Postgres: views, a repeated concurrent refresh, benchmarks

## Related Artifacts
- `drizzle/0009_ranking_markets.sql`
- `src/modules/serp-intelligence/ranking-checks.ts`

## Open Questions
- Mobile results are not measured. The market identity carries the device, so adding them needs no schema change.
