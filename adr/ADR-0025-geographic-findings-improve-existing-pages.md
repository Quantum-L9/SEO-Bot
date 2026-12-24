<!-- L9_META: layer=architecture, role=geographic_loop_adr, status=accepted, version=1.0.0 -->
# ADR-0025: Geographic Findings Improve Existing Pages

## Status
Accepted by the operator on 2026-12-24, with the plan of campaign WB-SEO-LOCAL-INTELLIGENCE-01. It extends ADR-0016 and ADR-0022 and amends neither.

## Date
2026-12-24

## Context
Rankings and local results now name their market (ADR-0023, ADR-0026). Nothing read them for a place: a client invisible in half of its declared states got no finding, and the improvement loop could not propose anything about it.

## Decision
1. **Four signals join the existing intelligence plane:**
   - `market_visibility_gap`: a keyword stays off the first page of a declared place;
   - `local_competitor_advantage`: the local pack or Maps of a declared place keeps listing others and not the client;
   - `ranking_page_mismatch`: another page than the declared one keeps ranking;
   - `undeclared_place_keyword`: a tracked keyword names a US state the client does not declare.
2. **Only declared places count.** A client without a declared geography, a market it no longer declares, and a whole country raise nothing.
3. **Unobserved is not weak.** A signal needs at least two checks, the latest three agreeing. The two visibility signals also need the first check to be four weeks old.
4. **The remedy is an existing page.** One proposal per page collects its places. It asks for facts the business can confirm, never for a page per place, and never names an office that was not declared.
5. **What the business serves is the operator's to declare.** `undeclared_place_keyword` is a diagnostic: it is recorded and proposes no change.
6. **An experiment is judged in the market its opportunity named.** It is read from the opportunity behind the experiment. A keyword found weak in several places is judged in the primary one when that is among them. When one release ships proposals about one keyword in two markets, they share an experiment, and its verdict closes only the findings of its own market.
7. **Nothing else about the loop changes.** The action is the existing `content_rewrite`, an operator approves it, and Website-Bot compiles it. The proposal contract is unchanged: the places travel in its text.

## Rationale
- A page per town with the town's name swapped in is a doorway page. Search engines demote those, and they claim nothing true.
- A new page ranks nowhere for weeks. Without the waiting period every launch would flood the approval queue.

## Consequences
- A client's first geographic findings appear about four weeks after its market is first measured. Places other than the primary one are checked in rotation, so theirs take longer. With more than about eleven of them, the checks of one keyword in one place are more than 45 days apart, and that place is reported only some of the time or not at all.
- Winning a place in the pack also needs a Google Business Profile, which the bot neither reads nor changes. The experiment measures the page's organic position, not its pack position.
- A finding whose market was not the one measured stays `actioned` until it expires. A later run finds it again if it is still real.
- When a page already has another finding (a ranking drop, a slow page), that one decides the action and the geographic evidence travels with it.

## Alternatives Considered
- **Proposing a new page for each weak place.** Rejected: see the rationale.
- **A separate geographic planner.** Rejected: it would duplicate approval, suppression and measurement.

## Validation/Evidence
- `tests/intelligence/geographic-signals.test.ts`, `tests/intelligence/calibration.test.ts`
- `tests/live/geographic-signals.live.test.ts` on real Postgres

## Related Artifacts
- `src/intelligence/signal-extractor.ts`, `src/intelligence/outcome-attributor.ts`

## Open Questions
- Only full state names are recognised in keywords. A city outside the service area is not detected.
