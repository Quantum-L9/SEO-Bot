# Campaign 10 — Research intelligence (SEO-Bot side, F-003 to F-006)

Status: spec committed first (GMP phase 0). Lane `c10-research-sb`, builder: coding agent.
Input: operator repair pack, Website-Bot `claude-code-web/vibrant-brown-9m0qjq` @ `63376e7`,
`docs/campaigns/campaign-10/upstream-repair-pack/` (`HANDOFF.md` rows F-003 to F-006,
`fresh-build-acceptance.md` item 1).

## Scope

Paths:
- `src/api/build-intelligence.ts`;
- `src/build-intelligence/competitive-landscape.ts`, `src/build-intelligence/query-portfolio.ts`;
- `src/services/dataforseo.ts`: `getOrganicSerp`, and the extraction of related queries and questions only;
- `src/build-intelligence/seo-content-blueprint.ts`: the question-evidence hand-off only;
- tests and `docs/campaign-10/`.

Out of scope: content duplication and structured-content FAQ logic, which belong to the
content-intelligence agent.

Standing hold: no paid DataForSEO, LLM or other provider calls. Recorded fixtures only.

## Acceptance criteria (verbatim from the CTO brief)

- **F-003:** SEO-Bot derives research queries from the client's business facts, offers, audience and route purpose, which the build-intelligence request already carries. It never searches navigation labels, and there is no curated keyword list.
  - Test: a national B2B services fixture and a local service fixture each produce relevant seeds, and navigation-label seeds are absent.
  - If the request lacks a field you need, raise a CTO-QUESTION FIRST, proposing the exact bot-interop field and version. The Website-Bot research lane will send it. Never change a public shape unilaterally.
- **F-004:** contractor and near-me expansions apply only where market intent supports them. There is no inference from arbitrary niche strings. Deterministic bounds and provenance are preserved.
  - Tests: a remote B2B fixture produces NO contractor or near-me queries; a local-service fixture keeps them.
- **F-005:** the people-also-ask, related-question and related-query items supported by DataForSEO are preserved with query, source and capture time. They carry through the landscape and blueprint to the consuming route plan. Observed questions are kept separate from inferred opportunities, and provider unavailability is never presented as observed.
  - Test: a mocked SERP with organic plus PAA items carries the questions through to the route plan.
  - Publish the exact field name and shape as a CTO-QUESTION early. The content-intelligence agent consumes it.
- **F-006:** `operator_exclusions` survive qualification and replacement donor selection.
  - Test: the own domain at rank 1 cannot be selected, and competing external sites stay eligible.
- No weakening of qualification to reach a donor count. Insufficient evidence is reported as insufficiency.
- Nothing QAP-specific is in product code.

## Workflow

GMP phases 0 to 6. The full suite is NOT RUN in chat; CI owns it. The PR records
failing-before and passing-after evidence for each finding.
