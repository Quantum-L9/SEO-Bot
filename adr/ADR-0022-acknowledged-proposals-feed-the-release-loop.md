<!-- L9_META: layer=architecture, role=proposal_release_loop_adr, status=accepted, version=1.0.0 -->
# ADR-0022: Acknowledged Proposals Feed the Release Loop

## Status
Accepted by the operator on 2026-12-23. It supersedes decision 3 of ADR-0021. Every other decision of ADR-0021 stands.

### Implementation note, 2026-12-23
The two parts described below as not built yet exist since campaign WB-SB-ACCELERATION-01, part P1. The listing route is `GET /api/build-intelligence/improvement-proposals`. Registration writes the stamp (`src/api/clients/improvement-stamps.ts`). The contract is `l9.improvement-proposal/v1` in bot-interop 1.10.0, which answers the open question. The approvals page says "Accept for the next release" where this ADR says "acknowledge".

## Date
2026-12-23

## Context
ADR-0021 removed SEO-Bot's site-source write path. Its decision 3 says that acknowledging a proposal sets the row to `approved` and that "No code acts on it". That left two gaps:

- An acknowledged proposal had no route to Website-Bot except an operator copying it by hand. ADR-0021 deferred the route until both repositories agree on a contract.
- Nothing measured whether the change worked. Other site changes were measured from the moment SEO-Bot logged or approved them, before any site had changed, so the verdicts compared two periods of the same page.

Campaign WB-SB-ACCELERATION-01 closes both. Reading and measuring an acknowledged proposal is code acting on it, so decision 3 cannot stand as written.

## Decision
1. **An acknowledged proposal may be read.** SEO-Bot may list a client's acknowledged, unreleased proposals to Website-Bot through a machine-authenticated, read-only route. Listing changes nothing. This route is not built yet.
2. **An acknowledged proposal may be measured, after its release only.** A row is recorded as executed and measured once it carries a confirmed release in `metadata.release` (`src/intelligence/release-stamp.ts`). The measurement window starts at the release, never at the approval. Without a release the row stays `approved` and unmeasured.
3. **The stamp comes from a registered Website-Bot release** that names the proposal. SEO-Bot must check that the proposal is acknowledged, belongs to that client and is unreleased. The code that writes the stamp is not built yet, so today no proposal is measured.
4. **Acknowledging still changes no site.** SEO-Bot writes no site source, repository or deployment (ADR-0021 decisions 1, 2, 4, 5 and 6). The operator puts the change in the client's site specification, and Website-Bot compiles and releases it.

### Not changed by this ADR
Approving a proposal of the intelligence plane (ADR-0016) also queues its follow-up job, such as a competitor analysis or an FAQ draft, when the rollout mode allows it. That predates this ADR. The job prepares or analyses and changes no site, but it can call paid providers, within the spend limits. A surpass proposal queues nothing.

### Amendments
- **ADR-0016**, decision 7: an approved action that needs a site change is measured from its confirmed release, not from its approval. A window already open for a change that was never released closes as `inconclusive`.

## Rationale
- A verdict is only worth storing if the change was live during the window.
- The operator keeps both decisions: whether to accept a proposal, and how the site changes.
- The stamp is data on an existing row, so no new store or queue is needed.

## Consequences
- More proposals wait in the approval queue as `pending_approval`. They were previously logged as executed.
- Until the release route exists, site changes produce no verdicts. That is correct: none can be proven.
- `INTEL-06` accepts a surpass proposal as executed only with a valid release stamp.

## Alternatives Considered
- **Keep ADR-0021 decision 3.** Rejected: proposals would stay hand-carried and unmeasured.
- **Measure from the approval.** Rejected: it credits or blames a change that nobody has made.
- **Let SEO-Bot apply acknowledged proposals.** Rejected: ADR-0001 and ADR-0021 give the site to Website-Bot.

## Validation / Evidence
- `tests/intelligence/`: nothing is executed or measured without a valid stamp, windows start at the release, and one release opens one experiment per client, metric and entity.
- `INTEL-06` in `scripts/intelligence/verify-invariants.ts`.

## Related Artifacts
- `src/intelligence/release-stamp.ts`, `src/intelligence/action-effects.ts`, `src/intelligence/lifecycle.ts`
- `docs/seo-sql/CONTRACTS.md` C3
- ADR-0001, ADR-0016, ADR-0021

## Open Questions
- The shape of the shared proposal contract is settled when the route is built.
