<!-- L9_META: layer=architecture, role=semantic_judge_enforcement_adr, status=proposed, version=1.0.0 -->
# ADR-0019: Semantic-Judge Enforcement and the Evidence-Bound Judge Report

## Status
Proposed. Accepted when the campaign 8 lane SB-2b pull requests merge.

## Date
2026-11-29

## Context
Structured content (ADR-0013, `src/build-intelligence/structured-content.ts`)
validates every generated route twice: deterministic checks (route and section
identity, metadata, internal links, claim grounding, section substance,
duplication and copy hygiene), then a semantic judge, an LLM call
(`CONTENT_VALIDATION`, `src/build-intelligence/content-validator.ts`).

The campaign 8 audit (root cause RC4) reproduced the judge as the gate most
likely to kill a legitimate run:

- A route passed only when the judge's raw `seo_blueprint_passed` was true, and
  nothing grounded that boolean. `contract_passed: false` with both lists empty
  also blocked.
- The judge's reply schema had four keys and no reason field. A bare veto
  triggered the route's one repair with empty instructions, then a 422 with
  empty `failed_requirements`.
- The judge was given the raw `search_context.topics` and `entities`, which
  Website-Bot's contract compiler had already removed as unsatisfiable from
  the section requirements, so it failed routes on demands the contract had
  withdrawn.
- When a repaired route failed only on the judge, the deterministic
  remediation ran, usually changed nothing, and the judge was asked again
  about the same text.

The operator decided (campaign 8, D7): while the bots are in development and
under test, an LLM judge's verdict does not stop a build; deterministic checks
are not judges and stay blocking. And (D8): a judge reports a critique, not a
bare verdict, in the shared judge report of campaign 8 section 10a, which
serves the organization's signal invariants L9-SIGNAL-001, -003 and -004.

## Decision

### 1. Enforcement is a setting with two values
`SEO_BOT_JUDGE_ENFORCEMENT` is registered in the config gateway
(`src/core/config.ts`, lane SB-3a, #185), so an invalid value fails
configuration validation at startup. `judgeEnforcement()`
(`src/build-intelligence/judge-enforcement.ts`) reads it through `getConfig()`
once per process, and the structured-content API passes it to the producer:

| Value | Meaning |
|---|---|
| unset or empty | `advisory` |
| `advisory` | The judge runs and reports. Its findings never fail a route, never consume the route's one authored repair, and never appear in the sealed `validation` block. |
| `blocking` | The judge is a gate, but only through evidenced findings (section 2). |
| anything else | configuration validation fails at startup. There is no silent fallback. |

The producer takes the mode per call (`StructuredContentDeps.judgeEnforcement`);
the API is its only production caller and always passes the configured value.
A direct caller that passes none (a unit test) gets `advisory`, and tests pass
the mode they assert.

Advisory is the default for development and test. Any production use of
SEO-Bot's structured content requires `blocking`, set explicitly. SEO-Bot does
not infer production from `NODE_ENV`: the production precondition for a client
site belongs to Website-Bot's deployment (campaign 8, D7 and lane WB-4).

Deterministic checks block in both modes. The content-repair bound stays at
one authored repair per route (ADR-0013; `MAX_REPAIR_ATTEMPTS_PER_ROUTE`).

### 2. The judge is evidence-bound
The judge's reply (`contentValidationVerdictSchema`) keeps its two booleans and
gains `findings`, `passes` and `not_assessed`. Each finding names a criterion
(`required_topic`, `required_entity`, `question_answered`,
`proof_requirement`, `search_intent`, `unsupported_claim`, `forbidden_claim`,
`other`), a location (a contract `section_id` plus a span quoted verbatim from
the judged route, or a contract `requirement_id`), what was observed, why it
fails, a severity, a confidence from 0 to 1, and a suggested direction
(`content`, `template`, `spec` or `gate`).

The judge's location is a claim, and SEO-Bot checks it
(`src/build-intelligence/semantic-judge-report.ts`):

- A quoted span counts only when it occurs in the judged route (in the named
  section when one is named), compared case- and whitespace-insensitively. A
  requirement id counts only when the contract route declares it.
- A finding with no verified location, or with no observed evidence, is kept
  as an **unsupported opinion**. It is reported and never dropped, never
  counted as a located defect, and never blocks in either mode. What did not
  check out is written into the finding's reason.
- The original verdict's string lists (`unsupported_claims`,
  `failed_requirements`) carry no location, severity or confidence. Their
  entries are kept as unsupported opinions with confidence recorded as 0 and
  severity `info`.
- In blocking mode a route fails on the judge only through a supported finding
  of severity `critical` or `major` whose criterion is not
  `unsupported_claim`. Claim grounding is deterministic authority
  (`claim-grounding.ts`); the judge runs only after the deterministic grounding
  passed, so its unsupported-claim opinions are reported, not enforced. This
  is the behaviour the previous code already had, where the judge's claims were
  intersected with the deterministic grounding result.
- A false verdict with no supported critical or major finding is
  **inconclusive**, not a failure, in both modes.
- A reply that cannot be parsed or validated, after the client's own bounded
  schema retry, is an unusable verdict: recorded inconclusive, blocking
  nothing. Provider, budget, truncation and configuration faults are not
  verdicts and still surface as their own typed errors.

### 3. The judge sees the clamped requirements
The judge is given the contract route's section requirements
(`content_requirements`, `proof_requirements`, `allowed_fact_ids`, objective),
its forbidden claims, its verified facts, its purpose, and its search intent
(`primary_intent`, `secondary_intents`, `primary_query`). It is no longer given
`search_context.topics` or `entities`, nor the raw SEO blueprint route.

### 4. The judge is never asked twice about the same text
The verdict on a text is a function of that text and the contract. Within a
route, a draft identical to an already validated one reuses that validation,
and the deterministic remediation re-validates only when it changed the text.
The temperature stays pinned at 0 (ADR-0017, `DEEPSEEK_PROVIDER_POLICIES`).

### 5. Every judged draft gets a shared judge report
Each draft that reached validation produces one `l9.judge-report/v1` report
(`packages/bot-interop/src/judge-report.ts`), validated with
`assertJudgeReport` before it leaves the producer:

- **Producer:** `seo-bot.semantic-judge`, provider `deepseek`, the configured
  model, the request settings (operation, policy, thinking, response format,
  temperature, and `model_source: configuration`), rubric
  `seo-bot.semantic-judge/2`.
- **Subject and lineage:** build id, route path, and the sha256 digests of the
  judged route and of the PageContentContract payload.
- **Verdict:** one trial per judged draft (`single_trial`), with the rule in
  words, including the enforcement mode.
- **Findings, passes, not assessed:** as in section 2. A pass with no listed
  passes names the sections judged; an inconclusive verdict says why. A draft
  the judge was not asked about (deterministic failure, resumed route) has a
  `not_run` report that says why.
- **Disposition:** whether the report was fed to the route's repair, and
  whether anything changed as a result. Delivery flags (returned to the caller,
  written to evidence) are set only where that delivery happens.

The reports travel in `StructuredContentEvidence.judge_reports`, in production
order, with `judge_enforcement`.

### 6. The sealed validation block describes the enforcing gates
In advisory mode a judge objection does not set
`validation.seo_blueprint_passed` to false: the block describes the gates that
enforce, and a package is sealed only when they pass. The judge's own verdict
is carried by its report, never folded into the block.

### 7. Delivery and order of checks
- The structured-content endpoint returns the producer's report beside the
  sealed artifact, as one additive top-level field `structured_content_report`
  (`l9.seo-bot-structured-content-report/v1`: `judge_enforcement`,
  `judge_reports`, `content_warnings`). The artifact's own fields and its
  integrity are unchanged; the report is never inside the sealed payload.
  The typed 422 bodies `CONTENT_REQUIREMENT_UNSATISFIED` and
  `STRUCTURED_CONTENT_SHAPE_INVALID` keep their fields and add the same report,
  covering every route judged before the failure. Each judge report delivered
  this way records `disposition.returned_to_caller: true`.
- `content_warnings` are the deterministic warnings on the accepted routes
  (cross-route near-duplicates; exact repeats in functional or FAQ sections):
  reported, failing nothing.
- The duplication and copy-hygiene check runs before the judge. A draft it
  already fails is not judged, and its report is `not_run` with the reason.

## Rationale
- An LLM verdict without a located reason can neither be acted on by a repair
  nor checked by a person. Requiring a verifiable location and evidence before
  a finding can block keeps the judge useful as a gate where one is wanted,
  without letting a single sampled opinion fail a paid build.
- Verifying the quoted span against the judged text is deterministic and
  cheap, and turns the judge's evidence into something the run can prove.
- Keeping unsupported opinions in the report, rather than dropping them, keeps
  the signal (L9-SIGNAL-001) and lets a person decide whether the gate's rule
  or the content is wrong (suggested direction `gate`).
- One setting, read once, means a run never changes enforcement half way and
  the mode is recorded with the evidence it produced.

## Consequences
- In advisory mode the judge spends tokens on every passing draft and can fail
  nothing. Its value is the report.
- Tests that asserted the old blocking default now assert blocking mode
  explicitly, with an evidenced finding; tests of the old judge-echo filters
  (golden runs #47, #50, #52, #53) now assert that a bare echo is an
  unsupported opinion that neither repairs nor vetoes. The lane pull request
  lists each changed test.
- A judge that does not return the new fields still parses: its false verdict
  is then inconclusive and blocks nothing in either mode.
- Run-evidence export of the judge reports, and accounting for shape retries,
  touch the run audit (`run-llm-audit.ts`, `run-evidence-store.ts`) and are
  decided with the campaign coordinator before they land.

## Alternatives Considered
- **Drop the judge.** Rejected: gates are not deleted (campaign 8, D6), and
  the critique is wanted.
- **Re-ask the judge on a disagreement, or vote over several trials.**
  Rejected for now: it multiplies spend, and campaign 8 rules out re-asking a
  verdict. The report shape already carries trials if one is added later.
- **Block on the judge's booleans when it lists any finding.** Rejected: an
  unlocated finding is exactly the bare verdict D8 forbids.

## Validation/Evidence
`tests/build-intelligence/semantic-judge-enforcement.test.ts` runs the real
DeepSeek client on a fake transport over the recorded thin-facts reply set
(`tests/build-intelligence/fixtures/thin-facts-plumbing.*`): an advisory
objection seals with the report in evidence; a five-route thin-facts package
seals in advisory mode; a bare false verdict is inconclusive in both modes; an
evidenced finding still fails after its one repair in blocking mode; quotes
that do not occur, findings without evidence, unsupported-claim findings and
minor findings do not block; an unusable reply is inconclusive; and the judge
prompt carries no raw search-context topics or entities. Run evidence is
validated fail-closed (`getRunLlmAudit`) for each of these runs.

## Related Artifacts
- ADR-0013 (structured content and the one bounded repair)
- ADR-0017 (bounded transport retry; judge temperature 0)
- `src/build-intelligence/judge-enforcement.ts`
- `src/build-intelligence/semantic-judge-report.ts`
- `src/build-intelligence/content-validator.ts`
- `src/build-intelligence/structured-content.ts`
- `packages/bot-interop/src/judge-report.ts` (shared, byte-identical in Website-Bot)
- Campaign 8 specification, sections 2 (D7, D8), 6 (RC4) and 10a (Website-Bot)

## Open Questions
- Whether a confidence threshold should gate blocking findings in addition to
  severity. Not adopted: no calibration evidence exists yet.
