<!-- L9_META: layer=architecture, role=provider_transport_retry_adr, status=proposed, version=1.0.0 -->
# ADR-0017: Bounded Transport Retry in the Direct DeepSeek Adapter

## Status
Proposed. Accepted when the campaign 8 lane SB-1 pull request merges.

## Date
2026-11-29

## Context
The build-intelligence producers (SEO content blueprint, structured content,
content validation) call DeepSeek directly through
`src/build-intelligence/deepseek-llm.ts`. Before this decision, any provider
fault failed the whole call at once. A single 429, 5xx, timeout or dropped
connection on route 3 of a five-route package therefore failed the package
and discarded the routes already accepted (campaign 8, root cause RC1).

DeepSeek documents two kinds of fault that this produces:

- HTTP 429 (rate limit), 500 (server error) and 503 (overloaded) are transient,
  and DeepSeek's guidance for them is to wait and retry
  (api-docs.deepseek.com, quick_start/error_codes).
- In JSON mode the reply `content` "may contain only spaces (appearing empty,
  even when `finish_reason` is `stop`)", and DeepSeek says to handle blank
  content by retrying the request (api-docs.deepseek.com, guides/json_mode).

Neither fault is evidence about the model's output. Each route has exactly one
bounded content repair (ADR-0013; `MAX_REPAIR_ATTEMPTS_PER_ROUTE = 1` in
`src/build-intelligence/run-llm-audit.ts`). Spending that repair on a provider
fault would be wrong twice: it would re-send a repair prompt for a draft that
was never judged, and it would leave no repair for a real content failure.

## Decision
The direct DeepSeek adapter retries a provider request that produced no usable
reply, as a **transport retry** that is separate from content repair.

1. **What is retried.** A thrown request (timeout or network error), an HTTP
   429, any HTTP 5xx, a 2xx body that is not JSON, and a JSON-mode reply whose
   content is blank or whitespace only with `finish_reason` `stop`. Nothing
   else is retried. Other 4xx responses (400, 401, 402, 422) are request or
   account faults and fail at once. A reply that finished for any reason other
   than `stop` stays typed as truncation (`DeepSeekOutputTruncatedError`) and is
   neither retried nor repaired.
2. **Bound and backoff.** Each logical call makes at most one first dispatch
   plus `transport_retry.max_retries` retries. The shipped default is 3. The
   configuration schema caps it at 5, so no configuration can make the loop
   unbounded. The wait before retry *n* (0-based) is
   `min(max_delay_ms, base_delay_ms × 2ⁿ)`, defaults 1,000 ms and 16,000 ms. A
   `Retry-After` header raises the wait to the provider's hint, never above
   `max_delay_ms`. The values live in the provider configuration document
   (`src/build-intelligence/deepseek-provider-config.ts`, replaceable via
   `DEEPSEEK_PROVIDER_CONFIG_PATH`).
3. **Each retry is a recorded provider attempt.** Every dispatch reserves spend
   in the direct spend ledger before it is sent, since the provider may charge
   for it. Every dispatch also records its own receipt, with `transport_retry`
   (0 for the first dispatch, then 1, 2, …), its own outcome (`TRANSPORT_ERROR`,
   `BLANK_REPLY`, or the final reply's outcome), `duration_ms`, and its
   measured or unknown cost. Spend in `l9.seo-bot-provider-attempts/v1` remains
   the sum of these receipts.
4. **It is not a content repair.** A transport retry re-sends the same prompt,
   and its receipts keep the call's `attempt` (`initial` or `repair`). It never
   consumes the route's one repair. Call counters and router attribution count
   the logical call once, on the reply that was usable. The run audit's
   `generation_calls = repair_attempts + 1` invariant is unchanged.
5. **When the bound is spent,** the failure surfaces as a typed provider error
   (`DeepSeekTransportError`, or `DeepSeekBlankReplyError` for blank replies,
   both 502). The producers treat every typed provider failure as terminal,
   never as a schema failure or invalid content, through one shared
   classification (`src/build-intelligence/provider-failures.ts`). The API
   answers a retryable status only when a re-send could succeed:

   | Failure of a DeepSeek call | API status | `provider_fault` |
   |---|---|---|
   | 429, 5xx, timeout, network, non-JSON body, blank reply (retries spent) | 502 | none |
   | `finish_reason` `insufficient_system_resource` or `aborted`; no `choices`, or no `finish_reason`, below the cap | 502 | none |
   | `finish_reason` `length` (the output cap), `content_filter`, any other | 422 | none |
   | 401, 403 | 500, `retryable: false` | `credential` |
   | 402 (insufficient balance) | 500, `retryable: false` | `configuration` |
   | any other 4xx | 500, `retryable: false` | `request_refused` |
   | provider not configured, invalid provider configuration | 500, `retryable: false` | `configuration` |
   | spend ceiling refused the dispatch | 402 | none |
   | spend ledger unreadable or unwritable | 503 | none |
6. **The content-repair bound is unchanged.** It stays at one per route. This
   decision adds no retry of any kind for model output that parsed but failed
   validation.

The decision covers SEO-Bot's direct DeepSeek adapter only. Website-Bot's
adapter is governed by its own ADR-0020, which forbids provider fallback and
automatic retry there. Nothing in this ADR changes Website-Bot.

## Rationale
- It applies the provider's documented guidance to the provider's documented
  transient faults, and only to those.
- Keeping transport and content retries in separate counters preserves the
  one-repair evidence that consumers verify from `route_evidence`.
- Per-dispatch receipts and per-dispatch spend reservations keep the cost of
  every retry visible and capped by the existing ceilings.

## Consequences
- A single transient fault no longer fails a paid package. The cost is
  bounded: at most `1 + max_retries` dispatches per logical call, each reserved
  against the spend ceilings.
- Worst-case wall time per logical call grows. With the defaults it is four
  dispatches, each up to `LLM_PROVIDER_TIMEOUT_MS` (240 s), plus waits of 1, 2
  and 4 s.
- The attempt receipts gain `transport_retry`, `duration_ms` and `temperature`,
  and the outcomes gain `BLANK_REPLY` and `SPEND_LEDGER_ERROR`.

## Alternatives Considered
- **Treat a provider fault as a content repair.** Rejected: it spends the
  route's only repair on output that was never produced.
- **Raise the content-repair bound instead.** Rejected by the campaign 8
  operator decision that retry counts for content repair are not raised.
- **Retry inside the router or an external job runner.** Rejected: the
  build-intelligence path is direct-to-DeepSeek by design (ADR-0011), and a
  retry outside the adapter cannot record per-dispatch receipts at the
  provider boundary.
- **Unbounded retry until success.** Rejected: an outage would become an
  unbounded spend and time sink.

## Validation/Evidence
- `tests/build-intelligence/deepseek-transport-recovery.test.ts`: covers 503 →
  blank → OK recovery with receipts and waits, blank-reply exhaustion,
  `Retry-After`, no retry on truncation, the typed ledger I/O error, pinned
  temperatures, and configured pricing.
- `tests/build-intelligence/deepseek-llm.test.ts`: transport failures are
  retried and never repaired, and a 400 is not retried.
- `tests/api/build-intelligence-provider-failures.test.ts`: an exhausted 503
  maps to 502 `DEEPSEEK_TRANSPORT_ERROR` with four transport receipts.
- `tests/api/build-intelligence-real-producer-failures.test.ts`: the statuses
  above through the real routes, producers and clients.

## Related Artifacts
- `src/build-intelligence/deepseek-llm.ts`
- `src/build-intelligence/deepseek-provider-config.ts`
- `src/build-intelligence/provider-attempts.ts`
- Campaign 8 specification, lane SB-1 (Website-Bot `docs/campaigns/`)
- ADR-0011 (direct provider isolation), ADR-0013 (one bounded repair)

## Open Questions
- Whether a `Retry-After` longer than `max_delay_ms` should fail at once
  rather than wait the capped time. Today it waits the cap.
