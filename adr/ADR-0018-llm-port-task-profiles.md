<!-- L9_META: layer=architecture, role=llm_port_adr, status=proposed, version=1.0.0 -->
# ADR-0018: LLM Port with Named Task Profiles; DeepSeek Direct by Default, Router Optional

## Status
Proposed. Accepted when the campaign 8 lane SB-3b pull request that carries it
merges. Supersedes the router-first parts of ADR-0003 and ADR-0011 (listed
under Consequences); the rest of both stays in force.

## Date
2026-11-29

## Context
Every SEO-Bot module call reaches a provider through `LlmService`
(`src/services/llm.ts`), which builds `@quantum-l9/llm-router` at construction
and requires both `OPENROUTER_API_KEY` and `PERPLEXITY_API_KEY` to do so. The
build path already calls DeepSeek directly (`src/build-intelligence/deepseek-llm.ts`,
ADR-0017). The result: the server needs two router keys to run modules whose
calls the operator wants served by DeepSeek, and a module's model is decided
inside the router by task type and complexity, where configuration cannot reach
it.

Campaign 8 records two operator decisions (Website-Bot
`docs/campaigns/campaign-8-spec-to-site-completion.md`, section 2):

- **D1.** DeepSeek is the primary LLM. In SEO-Bot the LLM-Router stays as an
  optional adapter.
- **D2.** Port/adapter architecture: module logic names a task profile, never a
  model or a vendor. Which provider and model serve a profile is configuration.

## Decision
1. **A port under `src/llm/`.** Modules call `LlmPort.complete` (text) or
   `LlmPort.completeJson` (validated JSON) with a provider-neutral request that
   names a **task profile** (`src/llm/profiles.ts`): `serp-analysis`,
   `link-prospecting`, `behavior-recommendations`, `aeo-content`,
   `plan-synthesis`. A module never names a model id or a vendor host.
2. **Profiles are configuration.** `src/llm/profile-config.ts` holds the map
   profile -> `{provider, model, parameters}` (`l9.seo-bot-llm-profiles/v1`).
   The shipped document maps every profile to DeepSeek. `LLM_PROFILE_CONFIG_PATH`
   names a JSON file that replaces it whole. Changing a profile's model is a
   configuration edit. DeepSeek models and prices are not repeated there: they
   are read from the one DeepSeek pricing source,
   `src/build-intelligence/deepseek-provider-config.ts` (ADR-0017), so the build
   path and the module path cannot price a model differently.
3. **Fail closed, never default.** An unknown profile
   (`LLM_PROFILE_UNKNOWN`), a document that does not map exactly the known
   profiles (`LLM_PROFILE_CONFIG_INVALID`), a model its provider does not
   declare, which for DeepSeek means a model with no configured pricing
   (`LLM_MODEL_NOT_CONFIGURED`), and a provider whose key is absent
   (`LLM_PROVIDER_NOT_CONFIGURED`) are refused before dispatch.
4. **Adapters.** DeepSeek is the default adapter. It owns no HTTP client: each
   call is one `createDeepSeekChat` call, an additive export of
   `src/build-intelligence/deepseek-llm.ts` that reuses the build path's own
   dispatch, bounded transport retry, per-dispatch spend reservation and attempt
   receipts (ADR-0017), with the model, output format, thinking mode and
   temperature taken from the profile. The build operations' behaviour is
   unchanged. The router adapter is constructed, and `@quantum-l9/llm-router`
   imported, only when a profile maps to the router and both
   `OPENROUTER_API_KEY` and `PERPLEXITY_API_KEY` (the router's own constructor
   needs both) are configured. With no router key
   nothing imports or constructs the router at boot. A router "model" is a
   declared capability class (`task_type`, `complexity`); the router picks the
   concrete model and budgets the call itself, as it does today.
5. **Spend and audit keep today's semantics.** For DeepSeek the shared
   transport reserves an upper bound (prompt bytes x input price + output cap x
   output price) before every dispatch, retries included, against the same
   monthly, weekly, global and daily ceilings the build path uses. A refusal is
   `LLM_SPEND_REFUSED` and nothing is sent. When a run recorder is supplied, each
   dispatch records one `ProviderAttemptReceipt` in the build path's shape
   (operation `profile:<name>`). The router budgets its own calls as it does
   today. Every port call still writes its `llm_usage` row (module, tier,
   purpose, tokens, cost); an unreported DeepSeek charge is written at its
   reservation upper bound, never as free.
6. **Truncation and repair.** A JSON reply that did not finish is the existing
   typed `LlmOutputTruncatedError`: never parsed, never repaired. A parse or
   schema failure is repaired at most once, and only when the caller asks
   (`schemaRepairAttempts: 1`). A provider fault is never repaired.
7. **Answer-engine observation stays a measurement adapter (ADR-0014).** Spike
   result (campaign 8 Q4), from DeepSeek's published API documentation only, no
   call made: DeepSeek's server-side web search exists only on the Responses
   API, only for `deepseek-v4-pro`, and its documented response carries no
   citation URLs (`output_text` parts have `type` and `text` only;
   `web_search_call` items have id, type and status; `usage.server_tool_use`
   counts searches). The observation contract returns the engine's own citations
   in its order, and the engine is the measurement subject. DeepSeek cannot
   serve that profile, so it keeps the Perplexity adapter, made optional
   (accepted by the campaign 8 coordinator, 2026-11-29): with
   `PERPLEXITY_API_KEY` absent, `runCitationCheck` returns
   `{status: "not_configured", engine: "perplexity", key: "PERPLEXITY_API_KEY"}`,
   sends nothing, stores no "not cited" row and raises no zero-citation alert;
   `AnswerEngineObservationPort.observe` refuses with
   `ANSWER_ENGINE_NOT_CONFIGURED` before any request.

## Rationale
- The operator's model choice becomes reachable by configuration, per profile,
  without a code change or a router release.
- Boot no longer depends on router keys the default path never uses.
- One reservation rule for every per-token-priced call keeps spend bounded the
  same way on the build path and the module path.

## Consequences
Superseded:
- **ADR-0003**, the tier-to-model mapping (fast tier = small model, strategic
  tier = large model, chosen in code). Tiers remain as the cost-accounting label
  written to `llm_usage.tier`; models are chosen per profile in configuration.
  The deterministic tier and the hard daily budget stand.
- **ADR-0011**, "General provider/model resolution belongs to
  `@quantum-l9/llm-router`" and "All normal LLM calls traverse `LlmService` and
  the shared router". Resolution belongs to the profile configuration; normal
  calls traverse the LLM port. The capability policy table and the
  search-versus-reasoning separation stand.

Other consequences:
- New module LLM work adds a profile (code: the name) and its mapping
  (configuration: the provider and model). It never adds a model literal.
- `LlmService` remains for callers outside the migrated modules until they move
  onto the port; it is no longer on the module path.
- A static guard test fails when a migrated module names a model id or a vendor
  host.

## Alternatives Considered
- **Keep the router as the only path, configure DeepSeek inside it.** Rejected:
  keeps both router keys required at boot, and model choice stays in the
  router's task-type table rather than in this repository's configuration.
- **Call the build-intelligence DeepSeek client from modules directly.**
  Rejected: it serves three fixed build operations with JSON-only output;
  modules would inherit those names and need text replies. The port reuses its
  transport instead (Decision 4).
- **A second DeepSeek HTTP client under `src/llm/`.** Rejected: two clients
  would drift on retry, spend and receipt rules.
- **DeepSeek web search for answer-engine observation.** Rejected on the
  documented contract (Decision 7).

## Validation / Evidence
- `tests/llm/port.test.ts`: every profile resolves to its configured model; a
  configuration change changes the model sent; unknown profile and unpriced
  model refused before dispatch; a router-mapped profile goes through the
  router adapter; JSON repair is bounded and never spent on a cut reply or a
  provider fault.
- `tests/llm/modules-on-deepseek.test.ts`: with no router or Perplexity key,
  each migrated module's call goes through the port, the DeepSeek adapter and
  the shared transport to a fake HTTP transport; the router package is never
  imported; receipts and spend refusal come from the shared transport; the
  answer-engine module returns its typed not-configured result.
- `tests/llm/no-model-or-vendor-outside-port.test.ts`: no file outside
  `src/llm/` and the named adapters names a model id or vendor host.
- DeepSeek documentation consulted for Decision 7 (via Context7,
  `/websites/api-docs_deepseek`): guides/responses_api (web search tool,
  `server_tool_use`), api/create-response (`ResponseOutputItem`), guides/search
  (standalone Search API and billing).

## Related Artifacts
- `src/llm/` (port, profiles, profile configuration, errors, adapters)
- ADR-0003, ADR-0011 (partly superseded), ADR-0014 (observation adapter),
  ADR-0017 (DeepSeek transport retry on the build path)
- Website-Bot `docs/campaigns/campaign-8-spec-to-site-completion.md`, D1, D2, Q4

## Open Questions
None.
