# Campaign 10 — Build economics (SEO-Bot side)

Status: spec committed first (GMP phase 0). Lane `c10-economics-sb`, builder: coding agent.
Base: `origin/main` @ `60be611`. Input: Website-Bot PR #402, `UPSTREAM_GAPS.md` §E.

## Objective

The operator needs a provable combined spend cap before any paid build. Two gaps exist on
SEO-Bot's side:

1. There is no per-build cap. Only DAILY_SPEND_CAP exists, and it counts all of that
   client's spend that day.
2. There is no DataForSEO price table.

As a result, one Website-Bot build can drive SEO-Bot past what Website-Bot reserved.

## Scope

- SEO-Bot's spend accounting, the DAILY_SPEND_CAP enforcement point and the
  build-intelligence request admission;
- `src/services/dataforseo.ts` (pricing only);
- the config, tests and `docs/campaign-10/` files;
- a bot-interop field only through a CTO-QUESTION.

Out of scope: the research-lane and transport-lane files beyond what admission requires.

Standing hold: no paid calls. Prices come from the providers' official documentation,
recorded with source and date.

## Acceptance criteria (verbatim from the CTO brief)

- **Per-build ceiling:** every build-intelligence request (preflight, landscape, blueprint,
  structured content) may carry a per-build ceiling in USD, which Website-Bot derives from
  its admitted reserve. SEO-Bot enforces it before every provider dispatch, retries
  included, as a hard stop. The ceiling uses SEO-Bot's existing spend accounting, not a
  parallel ledger.
  - If the request needs a bot-interop field, propose it in a CTO-QUESTION first. Additive
    only.
- **DataForSEO price table:** the endpoints SEO-Bot uses are priced from official
  DataForSEO documentation (cite the URL and the retrieval date). Spend is recorded per call
  with its estimated cost, and a provider-reported cost when the response carries one.
- **Unknown prices fail closed:** a provider or model call with an unknown price is refused
  when a per-build ceiling is set.
- **Reporting:** a per-build spend summary is returned to Website-Bot, so the build
  economics ledger shows SEO-Bot's actual cost per build.
- **Tests:**
  - the ceiling is hit on a retry, so the retry is refused;
  - an unknown price is refused;
  - the price table is applied;
  - the summary is returned;
  - DAILY_SPEND_CAP still applies.
- Nothing QAP-specific is in product code.

## Workflow

GMP phases 0 to 6. The full suite is NOT RUN in chat; CI owns it. The PR records
failing-before and passing-after evidence.

## Interface (CTO ANSWER Q11: request headers, no payload field)

Headers leave the sealed request and response payload digests untouched. bot-interop gets
constants for them in its next patch; this PR does not change `packages/bot-interop`.

| Header                   | Direction                                                                                                                   | Rule                                                                                                                                                                                    |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `x-l9-build-ceiling-usd` | request, on every build-intelligence endpoint (preflight, competitive-landscape, seo-content-blueprint, structured-content) | a decimal USD amount greater than 0 with at most 4 decimal places, otherwise HTTP 400. Absent: today's behaviour, no per-build ceiling; DAILY_SPEND_CAP and the period caps still apply |
| `x-l9-build-spend`       | response, on every producer response                                                                                        | the build's `l9.build-spend-summary/v1`, compact JSON                                                                                                                                   |

- The build is identified by the request body's `client_id` and `build_id`, which every
  producer request already carries; there is no separate build-id header. Preflight has no
  build, so it validates and echoes the ceiling and advertises both headers, the summary
  path and the price-table version under `capabilities.build_spend`.
- The summary is also readable at `GET /api/build-intelligence/build-spend?client_id=&build_id=`.
- DataForSEO counts toward the per-build ceiling and DAILY_SPEND_CAP (and the other period
  caps). Each call is reserved at its price-table estimate before dispatch, then
  reconciled to the provider-reported cost when the response carries one. An unknown price
  fails closed when a ceiling is set.

## Upper-bound reservations and overshoot (CTO REMEDIATE 214, AUDIT-214-1)

- **Every reservation is a true upper bound.**
  - **DataForSEO organic:** the price table bills "x5 base price per operator used". With n
    operators the whole task, add-ons included, is reserved at 5^n × its base price. That is
    no less than either reading of the table: 5n× (additive) or 5^n× (compounding).
  - **DeepSeek:** reserved at the peak table on the prompt's UTF-8 bytes plus 64 chat-template
    tokens. A token is at least one byte, so this bounds the prompt tokens. Output is
    reserved at the full output cap.
  - **Unbounded prices:** an endpoint or parameter that cannot be priced in advance stays
    unpriced, and it is refused under a ceiling.
- **Reconciliation.**
  - A call counts at its provider-reported cost once settled.
  - A usage-priced (DeepSeek) cost counts only when it is above the reservation; otherwise the
    call keeps counting at its reservation.
  - Once the build's counted spend reaches its ceiling, every further dispatch in that build is
    refused, even a free one.
- **Overshoot is reported, never hidden.** The `l9.build-spend-summary/v1` summary carries:
  - `counted_usd`: what the ceiling is enforced on;
  - `exhausted`: counted spend has reached the ceiling;
  - `overshoots[]`: each call settled above its reservation (`call_above_reservation`, with
    the reserved and actual cost and the settlement basis), and the build when counted
    spend is above its ceiling (`build_above_ceiling`).

### Worst case for one 5-route QAP build, in dollars

The figures come from the stage table in `BUILD_ECONOMICS_EVIDENCE.md`: 184 DeepSeek
dispatches, with every repair and transport retry spent. Prices are the peak `deepseek-v4-pro`
table: $1.32 per Mtok of input and $3.96 per Mtok of output.

**Assumed prompt sizes.** Each stage uses the largest prompt measured on the QAP fixtures, plus
2 KB of margin for a repair prompt's rejection reason (1 KB = 1,000 bytes):

| Stage                         | Measured max prompt | Assumed prompt | Dispatches | Input KB    |
| ----------------------------- | ------------------- | -------------- | ---------- | ----------- |
| Blueprint global intent       | 1.9 KB              | 3.9 KB         | 8          | 31.2        |
| Blueprint batch of 4 routes   | 9.3 KB              | 11.3 KB        | 8          | 90.4        |
| Blueprint batch of 1 route    | 8.9 KB              | 10.9 KB        | 8          | 87.2        |
| Structured content generation | 26.4 KB             | 28.4 KB        | 40         | 1,136.0     |
| Content validation (judge)    | 5.1 KB              | 7.1 KB         | 120        | 852.0       |
| **Total**                     |                     |                | **184**    | **2,196.8** |

**Cost:**

| Item                | Calculation                                               | USD    |
| ------------------- | --------------------------------------------------------- | ------ |
| DeepSeek input      | (2,196,800 bytes + 184 × 64 template tokens) × $1.32/Mtok | 2.9153 |
| DeepSeek output     | from the stage table                                      | 5.4965 |
| Donor page evidence | 12 × $0.00015                                             | 0.0018 |
| Landscape SERPs     | 72 × $0.004 (depth 20, keywords without search operators) | 0.2880 |

**Totals:**

- **Worst case without a competitive landscape: $8.41**, made up of $8.4136 reserved, of which
  $8.4118 is DeepSeek.
- **Worst case with a competitive landscape: $8.70** ($8.7016 reserved).

Each search operator in a landscape keyword multiplies that query's reservation by 5.

Under a ceiling `C`, the charge is at most `C`. The worst case above is what the build reserves
with no ceiling at all.
