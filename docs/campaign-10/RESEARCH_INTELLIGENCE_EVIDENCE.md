# Campaign 10 — Research intelligence evidence (F-003 to F-006)

Lane `c10-research-sb`. Spec: [`RESEARCH_INTELLIGENCE_SPEC.md`](RESEARCH_INTELLIGENCE_SPEC.md).
CTO answers Q8 (research context) and Q9 (question evidence) approved the shapes below.
No provider or model was called: every SERP is a recorded shape in a test fake.

## bot-interop 1.8.0 (additive minor; schema URIs unchanged)

| Type                                                                       | Where                                                            |
| -------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| `CompetitiveLandscapeResearchContext` (`schema: "l9.research-context/v1"`) | optional `research_context` on the competitive-landscape request |
| `ServiceAreaModel` = `local \| regional \| national \| remote_first`       | `research_context.service_area_model` (optional)                 |
| `CompetitiveLandscapeQuestionEvidence`                                     | optional `question_evidence` on `CompetitiveLandscapeV1`         |
| `ObservedQuestion`                                                         | optional `observed_questions` on `SEOContentRequirement`         |
| `QuestionEvidenceStatus`                                                   | optional `question_evidence_status` on `SEOContentBlueprintV1`   |

Contract digest (`BOT_INTEROP_CONTRACT_DIGEST`, `contracts/BOT_INTEROP_PARITY.json` `set_digest`):
`57b61604b472d2c8f150ac8241a465ad401895d4d38a8916bacff2a0b3b5bb8a`.

## F-005 field contract

```ts
// CompetitiveLandscapeV1
question_evidence?: {
  status: "observed" | "none_observed" | "provider_unavailable";
  items: Array<{
    question_id: string;   // `${query_id}-pq${n}`, SERP order within the query
    text: string;          // whitespace-collapsed, 1..300 chars
    kind: "people_also_ask" | "related_question" | "related_search";
    query_id: string;
    query: string;         // the research query whose SERP carried it
    source: "dataforseo";
    captured_at: string;   // ISO-8601, the SERP's observedAt
  }>;
};
// SEOContentRequirement (route level)
observed_questions?: Array<{ question_id; text; kind; query; source: "dataforseo"; captured_at }>;
// SEOContentBlueprintV1
question_evidence_status?: "observed" | "none_observed" | "provider_unavailable";
```

- `provider_unavailable` whenever any query's questions could not be read (task error,
  skipped as an already-failed purchase, or the provider reported no question evidence).
  Items read from other queries are kept, but the status never claims coverage.
- `none_observed` only when every query was read and none carried a question.
- Extraction (`extractSerpQuestions`): PAA element titles → `people_also_ask`;
  `related_searches` and `people_also_search` strings → `related_search`; deduplicated
  per kind, capped at 20 per kind, malformed elements skipped. `related_question` is
  reserved in the type; DataForSEO's organic SERP supplies no separate element for it.
- Blueprint hand-off: a route receives the items whose `query` equals its primary or a
  supporting query, deduplicated by text, on exactly one requirement (the first carrying
  inferred `questions`, else the first). They are never merged into `questions`, which
  stays the model's inferred list. The model prompt is unchanged.
- A landscape without `question_evidence` (sealed before 1.8.0) produces neither field,
  so its blueprint digest is unchanged. No sealed recording in this repository changed.

## Decisions (lane-local)

- F-003 seeds: offers in declaration order, then offer × audience (`"<offer> for <audience>"`,
  weight 0.5), at most 12, then caller seeds. Provenance: `rule` `offer` / `offer_audience`
  / `seed`, and `related_route_ids` = routes whose purpose contains every content word
  (3+ letters) of the offer. No keyword list.
- Navigation labels: a caller seed equal to a route `label` after normalisation is not
  searched and is recorded in `evidence.dropped_seeds` with reason `navigation_label`.
  A declared offer is kept even when a page carries the same label.
- `business_facts` are validated and accepted but not turned into query text: there is no
  deterministic rule that makes a fact a query without a curated key list.
- F-004: `contractor_variant`, `location_variant` and `near_me_variant` are market-intent
  rules. Without `research_context` every rule runs as before. With it they run only for
  `local` and `regional`; `national`, `remote_first` and an absent model (`unknown`) keep
  the intent-neutral rules. A round left empty by the policy is skipped, so round 3 still
  runs; bounds (3 rounds, 24 queries) are unchanged. Each expansion's provenance records
  `service_area_model`; `evidence.expansion_policy` records the policy.
- `seed_queries` is optional only with `research_context` (API returns 400 otherwise).
- F-006: already correct on main. Operator exclusions apply before qualification and to
  replacement donors in every expansion round. Pinned by `donor-exclusions.test.ts`.

## Evidence

Failing before: the new tests copied onto `origin/main` @ `60be611` and run there.

| Suite                                                                          | `origin/main`                                  | this branch |
| ------------------------------------------------------------------------------ | ---------------------------------------------- | ----------- |
| `tests/build-intelligence/research-intelligence.test.ts` (F-003, F-004, F-005) | 16 failed, 1 passed (the legacy-unchanged pin) | 17 passed   |
| `tests/build-intelligence/dataforseo-serp-questions.test.ts` (F-005 provider)  | 3 failed                                       | 3 passed    |
| `tests/api/build-intelligence-research-context.test.ts` (F-003 request)        | 2 failed, 2 passed (the 400 paths)             | 4 passed    |
| `tests/build-intelligence/donor-exclusions.test.ts` (F-006 pin)                | 4 passed                                       | 4 passed    |

`make test-fast`: 79 files, 1524 tests passed. Full suite NOT RUN in chat; CI owns it.

## Audit repair (CTO REMEDIATE, audit verdict FAIL at `d14a93b`)

| Finding                                                                                      | Repair                                                                                                                                                                                    | Evidence                                                                                                     |
| -------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| AUDIT-212-1 (F-006): `blog.<excluded>` was selected as a donor                               | `isOperatorExcluded`: an exclusion covers the domain and every subdomain, on label boundaries (`notclient-b2b.example` stays eligible)                                                    | fails on `207d0d3`, passes now; plus a look-alike negative case and a unit test                              |
| AUDIT-212-2 (F-003): "About" vs label "About Us" and "Contact us" vs "Contact" were searched | `labelSignature`: a caller seed is dropped when its sorted set of words equals a label's after lower-casing, punctuation removal, filler words (us, our, the, page, …) and singular forms | fails on `207d0d3`, passes now; "contact center CRM transformation" is kept as a caller seed and as an offer |

bot-interop 1.8.0 is unchanged (digest `57b61604b472d2c8f150ac8241a465ad401895d4d38a8916bacff2a0b3b5bb8a`).
