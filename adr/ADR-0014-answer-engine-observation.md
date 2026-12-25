<!-- L9_META: layer=architecture, role=answer_engine_observation_adr, status=accepted, version=1.0.0 -->
# ADR-0014: Answer Engine Observation Is a Measurement Adapter

## Status
Accepted.

## Date
2026-08-14

## Context
AEO/GEO requires observing whether specific answer engines cite the client.

When measuring a named answer engine, provider identity is part of the experiment
and cannot be delegated to a generic model-selection policy.

This is distinct from general reasoning.

## Decision
SEO-Bot will introduce:

```
AnswerEngineObservationPort
```

with semantics equivalent to:

```
observe:
  engine: perplexity
  query: ""
  target_domain: ""
```

Supported implementations may intentionally call the exact engine being measured.

The adapter returns normalized observation evidence:

```
engine: ""
query: ""
observed_at: ""
response_excerpt: ""
citations: []
target_cited: false
target_url: null
competitor_citations: []
```

Provider-specific HTTP/API logic lives **only** inside this adapter.

The observation result is evidence. It is **not** an SEO strategy, ranking truth,
content-generation result, or final factual adjudication.

General modules may **not** directly call Perplexity or another answer-engine API.

## Consequences
- The architecture permits legitimate provider-specific measurement without
  creating a general provider bypass.
- AEO observations remain comparable over time even if the preferred reasoning
  model changes.

## Validation / Evidence
- Static checks reject direct answer-engine API hostnames outside approved
  observation adapters.
- Integration tests verify the adapter records engine identity and observation
  provenance.

## Related
- ADR-0011 (Search, Reasoning, and Provider Isolation) — the single sanctioned
  exception to provider isolation.
- ADR-0012 (CompetitiveLandscape Authority) — observation evidence is not ranking
  truth.

## Amendment (2026-12-04, campaign 10) — unobserved is not negative; route-owned FAQs

- A citation check that could not observe the engine (an error, or a platform
  with no observation API) is `unobserved`. It is not stored as "not cited",
  is not counted in `totalChecked`, and never feeds the zero-citation alert;
  the outcome reports it as `unobservedCount`.
- Monthly FAQ optimization uses the route-owned content authority: the
  client's latest sealed PageContentContract. Each observed un-cited query goes
  to the route with an FAQ section that owns its information need, and that
  route's path is the FAQ destination; there is no hardcoded `/faq` page. A
  query no route owns is reported, not written anywhere.
- The FAQ prompt asks for answers from the route's verified facts only and
  sets no statistic or data-point target. A draft with a number no verified
  fact states, or a token answer, is dropped and reported.

## Amendment (2026-12-24, WB-SEO-AEO-GEO-01) — what counts as an observed citation

- **Engine.** Perplexity ended support for Sonar Chat Completions on 2026-09-27
  and the model this port asked for is gone from its documentation. The port now
  asks the Agent API (`POST /v1/agent`, `effort: "fast"`, Perplexity's documented
  replacement for `sonar`), with the same provider and key.
- **Cited** means a `[n]` marker in the answer names a source the reply returned.
  A source that was only retrieved is recorded, not counted.
- **Unobserved** now includes a reply that failed or did not finish, has no
  answer, returned no sources, or marks none of them. None of these is "not
  cited". A run that observed nothing is stored as `failed`.
- **The client** is matched by host against what it declares: its domain, its
  site spec's origin and `aliases`, and the addresses it moved from, with or
  without `www.`. A client address inside another site's URL is not a citation.
- **A competitor** is a business the client was seen ranking against
  (`competitor_snapshots`) that `domain-classification.ts` does not exclude as a
  directory, publisher, social network or marketplace. Its host is stored, not
  its URL. Every other source claims nothing.
- **Questions** are read, never generated: the operator's `aeoQueries`, else the
  sealed content plan's questions and primary queries, else the target keywords.
  The last two are recorded as `inferred`. Runs whose question set has the same
  digest are comparable.
- **Evidence** of each run is an `aeo:check-citations:evidence` row in
  `job_executions`: engine, model, question set, content plan, every source and
  what it was taken for, unobserved reasons, and the cost the engine reported.
- **Limits.** This observes an API. It is not proof of what a person sees in
  Perplexity's app. ChatGPT Search, Gemini, Copilot, Claude Search and Google's
  AI Overviews and AI Mode have no observation port and stay unobserved.
- `aeo_citations` rows written before this amendment used substring matching and
  questions that changed weekly. They are kept, and are not comparable with
  later ones.

### From an un-cited question to a measured site change

- `aeo:optimize-faqs` reads the newest check of each question in the last 30 days,
  counted from the client's first recorded run. A question cited since is no gap.
- For a page that owns such questions it stores one `faq_content_add` row in
  `action_log`: proposal only, `pending_approval`, with the exact questions and
  answers and the ids of the checks it rests on. A draft the build's own claim
  rules would refuse is dropped. A page with an open proposal gets no second one.
- From there it is the release loop of ADR-0021. Website-Bot receives the checks as
  `evidence_refs` of kind `answer_engine_observation`; the contract is unchanged.
- The release is judged by the client's citation rate on that engine. That covers
  all of the client's questions, not one page. Only questions asked in both windows
  count, checks older than the first recorded run count for nothing, and a rise
  from 0 of at least 10 points counts as an improvement.
