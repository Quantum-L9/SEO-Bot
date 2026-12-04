# Campaign 10 — Content intelligence (SEO-Bot): F-008, F-009, aeo-geo

Owner: SEO-Bot. SEO-Bot owns content intelligence for every client. Fix it at its owner so every
generated site automatically gets:

- substantive researched FAQs;
- route content that adds distinct knowledge;
- no fabrication.

No QAP-specific content or keyword lists.

## Scope

- Repository set: Quantum-L9/SEO-Bot (write); Quantum-L9/Website-Bot (read only). One PR in SEO-Bot.
- Allowed paths: `src/build-intelligence/structured-content*.ts`,
  `src/build-intelligence/seo-content-blueprint.ts`, `src/build-intelligence/content-duplication.ts`,
  `src/modules/aeo-geo/`, matching `tests/`, `docs/campaign-10/`, `adr/` (amend an existing ADR only).
- Not touched: `src/services/dataforseo.ts`, `competitive-landscape.ts`, `query-portfolio.ts`
  (research lane, F-003 to F-006); the discoverability files of PR #210.
- Contract changes to `packages/bot-interop` require a CTO-QUESTION first.
- Standing hold: no paid provider call, no live LLM call. Recorded fixtures only.

## Acceptance criteria (verbatim)

### F-008, FAQ coverage

- Every route slot that requires an FAQ yields substantive question and answer pairs grounded in
  verified facts and sources. A missing or empty required FAQ fails before publication, in the
  existing structured-content validation, never with a silent empty section.
- Every FAQ item carries provenance: observed buyer question (with query, source and capture time)
  versus inferred opportunity.
- The observed-question evidence comes from the research lane (F-005). Define the exact field your
  code consumes, raise a CTO-QUESTION with that interface, and code against it with a recorded
  fixture until it lands.
- "Provider unavailable" must never masquerade as observed questions.

### F-005 partial provider failure (CTO ruling, 2026-12-04, AUDIT-211-1)

- Under `question_evidence_status: provider_unavailable`, the blueprint's `observed_questions` came
  only from the queries that succeeded. They are genuine observations: keep them, and keep each
  item's observed provenance (query, source, captured_at).
- Record the incompleteness: the route's FAQ evidence is marked partial (`evidence_partial`, with the
  `provider_unavailable` status carried through) and is never treated as complete coverage.
- Never synthesize observed items for the failed queries, and never relabel inferred questions as
  observed.
- Generation continues: a partial provider failure never aborts the site. Only a REQUIRED FAQ ending
  up empty fails, per F-008.

### F-009, semantic duplication

- Different wording is not different information. Extend the existing `content-duplication.ts` and
  structured-content checks, with no new judge framework, so substantive cross-route duplication of
  main content fails rather than warns.
- Legitimate shared brand facts, navigation and short linking summaries must still pass.
- Tests: a known-bad paraphrase of the homepage on a service route FAILS; a known-good distinct
  explanation with shared brand facts PASSES; FAQ answers repeated verbatim across routes FAIL.

### aeo-geo reconciliation

- `src/modules/aeo-geo/index.ts` monthly FAQ optimization must use the same route-owned content
  authority.
- Remove the pressure to produce numerical claims or invented data.
- Remove the hardcoded `/faq` destination: use route ownership from the content plan.
- Distinguish unobserved or unverified results from negative citation results.
- Tests cover each.

### Route information need

- One primary information need per route, from the existing global route intent plan. Overlapping
  topics are summarized and linked, not repeated. A test proves it on a 5-route fixture.

### Genericity

- Everything is generic: tests use at least two dissimilar fixtures (a national B2B services
  business and a local service business). No QAP strings appear in product code.

## Done

`CTO-STATUS: ready-to-merge <pr> <head sha>` with failing-before and passing-after evidence for each
finding (test names, commit hashes before and after the fix) and the F-005 interface consumed.
