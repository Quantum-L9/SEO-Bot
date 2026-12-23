# Campaign 10 — Build economics evidence (SEO-Bot side)

Lane `c10-economics-sb`. Spec: [`BUILD_ECONOMICS_SPEC.md`](BUILD_ECONOMICS_SPEC.md).

## Interface (CTO-QUESTION Q11; no bot-interop change)

| Direction             | Carrier                                                                                                                           | Shape                                                           |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| Website-Bot → SEO-Bot | request header `x-l9-build-ceiling-usd` on preflight, landscape, blueprint, structured content                                    | decimal USD > 0, at most 4 decimal places (else 400)            |
| SEO-Bot → Website-Bot | response header `x-l9-build-spend` on every producer response, and `GET /api/build-intelligence/build-spend?client_id=&build_id=` | `l9.build-spend-summary/v1`                                     |
| Discovery             | preflight `capabilities.build_spend`                                                                                              | header names, summary path, price-table version, echoed ceiling |

The ceiling is recorded once per `(client_id, build_id)` in the existing build-intelligence
spend ledger (`.l9/build-intelligence/spend-ledger.json`); the latest value applies. Preflight
makes no provider call, so it validates and echoes the ceiling without recording it.

## Enforcement

- Every DeepSeek dispatch and every DataForSEO HTTP call, retries included, is reserved in
  the ledger before it is sent. A reservation that would pass the build ceiling, or any of
  the existing caps (monthly, weekly, global, DAILY_SPEND_CAP), is refused and nothing is
  dispatched (`BudgetExhaustedError`, HTTP 402).
- DataForSEO calls now count toward the existing client caps as well as the build ceiling.
- A call with no known price is refused when the build has a ceiling. DeepSeek already
  refused an unpriced model in every case.
- A spend refusal ends the build: the landscape propagates it, structured content treats it
  as terminal, and the blueprint's donor-evidence fetch now rethrows it instead of skipping
  the URL.
- After a call, its actual cost is appended as a settlement. A DataForSEO call then counts
  toward every cap at its provider-reported `cost` (reconciliation, CTO ANSWER Q11); an
  unsettled call keeps counting at its reservation. DeepSeek's usage-priced cost is
  reported in the summary only, and its calls keep counting at their reservations.

## DataForSEO price table (`DATAFORSEO_PRICE_TABLE`, retrieved 2026-12-04)

| Endpoint                             | Price                                                                                                                                                                                                                                                                                                  | Source                                                             |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------ |
| `/serp/google/organic/live/advanced` | Live mode $0.002 per SERP of up to 10 results; +1 base per further 10 results of depth (rounded up); ×5 per search operator used (reserved as 5^n for n operators); +1 base each for `calculate_rectangles`, `load_async_ai_overview`, `resolve_poisoned_results`; +$0.00015 per People Also Ask click | https://dataforseo.com/pricing/google-serp/google-organic-serp-api |
| `/on_page/instant_pages`             | $0.00015 per page; `load_resources` +$0.0003, `enable_javascript` +$0.00135, `enable_browser_rendering` $0.0051 total, `enable_content_parsing` and `calculate_keyword_density` +$0.00015 each                                                                                                         | https://dataforseo.com/pricing/on-page/onpage-api                  |
| `/backlinks/summary/live`            | $0.024 per task + $0.000036 per row; a summary task names one target and returns one result row, so it is reserved at $0.024036 (not on the build path)                                                                                                                                                | https://dataforseo.com/pricing/backlinks/backlinks                 |
| `/backlinks/backlinks/live`          | $0.024 per task + $0.000036 per row, the same Backlinks API rate; the request's `limit` bounds the rows, and without one it is unpriced (scheduled prospect job; not on the build path)                                                                                                                | https://dataforseo.com/pricing/backlinks/backlinks                 |

The endpoint pages (`docs.dataforseo.com/v3/serp/google/organic/live/advanced/`,
`docs.dataforseo.com/v3/on_page/instant_pages/`) define the billing rules and the response
`cost` field ("total tasks cost, USD"). The landscape requests depth 20, so one query
reserves $0.004.

## Worst case for one 5-route build

Under a ceiling `C`, the most SEO-Bot can be charged for the build is `C`. Every dispatch
is reserved before it is sent at an upper-bound price, and a refused dispatch is never
sent. DeepSeek is reserved at the peak table on prompt bytes, which bound prompt tokens,
plus the full output cap. DataForSEO is reserved at the table price; DataForSEO refunds
results it does not return. After a response, a DataForSEO call counts at the cost the
provider reported, which is what was charged. So the charge is at most the counted total,
which is at most `C`.

Uncapped bound, from the code's own constants (5 routes):

| Stage                         | Dispatches (calls × attempts)                                | Output tokens reserved per dispatch | Output USD at $3.96/Mtok          |
| ----------------------------- | ------------------------------------------------------------ | ----------------------------------- | --------------------------------- |
| Blueprint global intent       | 2 (1 + 1 repair) × 4 (1 + 3 transport retries) = 8           | 5,000                               | 0.1584                            |
| Blueprint batch of 4 routes   | 8                                                            | 14,500                              | 0.4594                            |
| Blueprint batch of 1 route    | 8                                                            | 4,000                               | 0.1267                            |
| Structured content generation | 5 routes × 2 (1 + 1 repair) × 4 = 40                         | 12,000                              | 1.9008                            |
| Content validation (judge)    | 5 routes × 3 validations × 2 (1 + 1 schema repair) × 4 = 120 | 6,000                               | 2.8512                            |
| **DeepSeek output**           | **184**                                                      |                                     | **5.4965**                        |
| DeepSeek input                | 184                                                          | prompt bytes × $1.32/Mtok           | 0.2429 per 1 KB of average prompt |
| Landscape SERPs               | ≤ 24 queries × ≤ 3 billable calls = 72                       | —                                   | 72 × $0.004 = 0.2880              |
| Donor page evidence           | ≤ 6 URLs × 2 attempts = 12                                   | —                                   | 12 × $0.00015 = 0.0018            |

Uncapped worst case = $5.7863 + $0.2429 × (average prompt KB) + $0.0155 of chat-template
tokens. At the measured QAP prompt sizes plus a 2 KB repair margin this is $8.70, or $8.41
without a landscape; `BUILD_ECONOMICS_SPEC.md` shows the arithmetic. That is the reservation total, which is an upper bound. A successful build
without retries or repairs is 13 DeepSeek calls and at most 30 DataForSEO calls.

## Evidence

Failing before: the new tests copied onto `origin/main` @ `60be611` fail to load
(`build-spend-admission.js` does not exist): main has no per-build ceiling, no DataForSEO
reservation and no price table.

| Suite                                              | `origin/main` | this branch |
| -------------------------------------------------- | ------------- | ----------- |
| `tests/build-intelligence/build-economics.test.ts` | fails to load | 22 passed   |
| `tests/api/build-intelligence-build-spend.test.ts` | fails to load | 3 passed    |

The tests cover:

- the price table applied;
- a DataForSEO retry and a DeepSeek transport retry, each refused at the ceiling;
- an unpriced call refused under a ceiling and admitted without one;
- DAILY_SPEND_CAP, including across two builds of one client;
- the summary returned in the response header and on the GET path;
- a malformed ceiling refused;
- preflight discovery;
- a donor-evidence refusal stopping the blueprint before any model call.

`make test-fast` passes. Full suite NOT RUN in chat; CI owns it.
