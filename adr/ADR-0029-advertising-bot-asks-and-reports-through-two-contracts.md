# ADR-0029: Advertising-Bot Asks and Reports Through Two Contracts

## Status
**Accepted** (2026-12-27, operator: the SEO-ADVERTISING-INTEROP-01 mandate).
Extends [ADR-0016](ADR-0016-intelligence-plane.md). It is not changed.

## Context
Advertising-Bot needs two things of SEO-Bot: whether a landing page is a verified release, and a
place to deliver a paid result. SEO-Bot offered neither, so Advertising-Bot could not name a
contract (blocker SCE-FPR-B18).

SEO-Bot already checks every page of a client twice a day and records each production release. It
kept the links those checks found and dropped the verdicts. It had nowhere to put a paid result.

## Decision
1. Two contracts, published in `contracts/advertising/`:
   `urn:l9:seo-bot:landing_release:1.0` and `urn:l9:seo-bot:paid_signal:1.0`. The files are written
   from the schemas the routes validate with, and a test refuses a difference.
2. **Evidence of a landing page** is the verdict of the existing check, stored per page in
   `job_executions` under the release that was on record when the check began and when it ended.
   A check that spans a release is stored for neither, and one that used another site spec than the
   release came with (a later preview replaces the stored one) is not stored. There is no new check
   and no new job.
3. The answer carries the release's id, the verdict and its dates. `found` does not mean verified:
   `fail` and `not_run` are said as such. A verdict is valid for 26 hours, which is two checks and a
   margin. An expired one is returned with its own dates.
4. A production release queues one check at once. For two hours without a verdict the answer is
   `unavailable`, which says "ask later". After that it is `missing` or `not_run`, so that a check
   that never succeeds cannot hold an answer open.
5. **A paid result** is one row in `paid_performance_signals`, keyed on the signal's own id. The same
   content again is `known`; other content under that id is refused. Its only reader is the reporting
   plane. No extractor, proposal or job reads it, because none is authorized to act on it.
6. **The caller** has its own key, `ADVERTISING_BOT_API_KEY`. It opens these two routes and nothing
   else, no other key opens them, and startup fails when it equals another key.
7. **The tenant** in a request is a claim. It counts only when an operator bound that name to exactly
   one active client (`clients.config.advertising.tenant_ref`, operation `advertising`). An unknown,
   unbound and ambiguous name get the same 403.

## Rationale
- The verdict is written where checks and their history already are, so it needs no table. A paid
  result needs a unique key that the database enforces, so it does.
- A third outcome besides found and missing matters to the caller: Advertising-Bot stops a running
  campaign when a page is missing, and waits when the answer is unavailable.

## Consequences
- **What is not proven:** that the live page is byte for byte the released one. Website-Bot's
  `content_digest` comes from a browser render, which SEO-Bot cannot repeat, and the page carries no
  mark of its release. The check reads what is live while that release is on record as current. A mark
  in the page would close this and belongs to Website-Bot.
- A client whose `verify` capability is off, or that has no production release, has no verified page.
  Nor has any client while `DISCOVERABILITY_CONTRACT_SOURCE` is unset or names a check contract without
  transport checks (before 1.2.0): the first makes every check fail closed, the second leaves the
  origin unchecked, which is said as `not_run`.
- After a preview with a changed site spec, evidence is not renewed until the next production release
  and expires after 26 hours. That fails closed.
- One tenant name is one client. An advertiser with two sites needs two names.
- The contracts say when an answer counts. A client that reads the HTTP status alone is wrong.
- A signal is never deleted. A client that has one cannot be deleted from the database without it.

## Alternatives Considered
- **The reporting gateway.** Its agent audience sees no client identity by design, and it is read-only.
- **The build-intelligence key.** It is Website-Bot's and opens paid model calls.
- **Taking the tenant from the request, or from Website-Bot's client id.** Either would let a caller
  that knows a name read another client.
- **A signature per message.** A key over TLS is what the other machine surfaces use. The signal id
  already makes a repeat harmless.

## Validation/Evidence
- `tests/modules/discoverability/landing-evidence.test.ts`, `tests/api/advertising.test.ts`,
  `tests/live/advertising.live.test.ts` (Postgres).

## Related Artifacts
- [The contracts](../contracts/advertising/), [how to use them](../docs/api/advertising.md),
  migration `0014_paid_performance_signals`.

## Open Questions
- Whether a paid result may become an opportunity signal. It needs its own decision and its own floor.
