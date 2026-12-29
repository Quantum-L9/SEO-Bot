/* L9_META
 * layer: module
 * role: seo_bot_engine
 * status: active
 */

/**
 * ═══════════════════════════════════════════════════════════════════════════════
 * AnswerEngineObservationPort — the ONE sanctioned boundary where a provider is
 * named directly outside @quantum-l9/llm-router.
 *
 * AEO/GEO measures whether a specific answer engine (e.g. Perplexity) cites the
 * client. Here the engine IS the measurement subject, so calling it directly is
 * legitimate — but it is confined behind this port so no general SEO module ever
 * reaches a provider API directly, and the coupling is explicit and swappable.
 *
 * This port performs OBSERVATION only (does the engine cite us?). It is NOT a
 * generation/reasoning path and must never be used to route content, blueprint,
 * or validation work — those go through the router policy.
 * ═══════════════════════════════════════════════════════════════════════════════
 */

import axios from "axios";
import type { ProviderSpendGate } from "../../build-intelligence/spend-ledger.js";
import { getConfig } from "../../core/config.js";
import { publishDirectProviderBypass } from "../../services/llm-run-recorder.js";

/** Stable identifier for this bypass site in run evidence. */
const BYPASS_SITE = "aeo-geo:answer-engine-observation";

/** A single answer-engine response observed for a query. */
export interface AnswerEngineObservation {
  /** The engine's natural-language answer (truncated by the caller as needed). */
  content: string;
  /** Source URLs the answer cites, in the order the answer first cites them. */
  citations: string[];
  /** Every source URL the engine returned, cited or not. A retrieved source is not a citation. */
  retrieved?: string[];
  /** The model the engine reports having answered with. */
  model?: string;
  /** What the engine reports the request cost, in US dollars. */
  costUsd?: number;
}

/** Named engines this port can observe. */
export type AnswerEngineId = "perplexity";

export interface AnswerEngineObservationPort {
  readonly engine: AnswerEngineId;
  /**
   * Whether the engine's credential is configured. The engine is optional
   * (ADR-0018, campaign 8 Q4): with no key the observation is not configured,
   * and nothing is sent.
   */
  isConfigured(): boolean;
  observe(query: string, signal?: AbortSignal): Promise<AnswerEngineObservation>;
}

/** The engine's credential is absent. Nothing was sent and no bypass was recorded. */
export class AnswerEngineNotConfiguredError extends Error {
  readonly code = "ANSWER_ENGINE_NOT_CONFIGURED";
  constructor(
    readonly engine: AnswerEngineId,
    readonly key: string,
  ) {
    super(`${key} is required by the ${engine} answer-engine observation and is not configured`);
    this.name = "AnswerEngineNotConfiguredError";
  }
}

/**
 * The engine replied, but the reply does not show what it cites: it failed, has
 * no answer, returned no sources, or marks none of them in the answer. Nothing
 * was observed, so the caller must not read it as "the client is not cited".
 */
export class AnswerEngineUnobservedError extends Error {
  readonly code = "ANSWER_ENGINE_UNOBSERVED";
  constructor(
    readonly engine: AnswerEngineId,
    readonly reason: string,
  ) {
    super(`${engine} reply shows no citations to read: ${reason}`);
    this.name = "AnswerEngineUnobservedError";
  }
}

const PERPLEXITY_KEY = "PERPLEXITY_API_KEY";

function perplexityKey(): string | undefined {
  const value = getConfig().PERPLEXITY_API_KEY;
  return value !== undefined && value.trim() !== "" ? value : undefined;
}

const PERPLEXITY_PATH = "/v1/agent";

/**
 * The search effort asked for. Perplexity's migration guide maps the retired
 * `sonar` chat model to `fast`, whose own instructions make it search before it
 * answers and mark its sources in the text as `[n]`.
 */
const PERPLEXITY_EFFORT = "fast";

/** Longest answer asked for. One that is cut off is reported unobserved, not as "not cited". */
const PERPLEXITY_MAX_OUTPUT_TOKENS = 4096;

/**
 * What one call is reserved at, in USD, until the reply reports its cost. `fast` runs one
 * step at twice the listed token prices. With its dearer fallback model the longest answer
 * costs 0.01 and the search 0.001; the rest covers some 75,000 tokens of search results.
 * Prices read on 2026-12-29: docs.perplexity.ai, Pricing, Effort and Models.
 */
const PERPLEXITY_RESERVED_USD = 0.05;

/** A citation marker in an answer: `[1]`, `[web:1]` or a list such as `[1, 2]`. */
const CITATION_MARKER = /\[((?:web:)?\d{1,4}(?:\s{0,3},\s{0,3}(?:web:)?\d{1,4}){0,20})\]/g;

type Json = Record<string, unknown>;
const records = (value: unknown): Json[] =>
  Array.isArray(value)
    ? value.filter((item): item is Json => typeof item === "object" && item !== null)
    : [];

/** What the reply says it cost, in USD. Perplexity calls this figure an estimate. */
function reportedCostUsd(data: unknown): number | undefined {
  const usage = (data as { usage?: { cost?: { total_cost?: unknown } | null } | null } | null)
    ?.usage;
  const cost = usage?.cost?.total_cost;
  return typeof cost === "number" && Number.isFinite(cost) ? cost : undefined;
}

/** The source numbers an answer cites, in the order it first cites them. */
function citedNumbers(answer: string): number[] {
  const cited = [...answer.matchAll(CITATION_MARKER)].flatMap((marker) =>
    (marker[1] ?? "").split(",").map((part) => Number(part.trim().replace("web:", ""))),
  );
  return [...new Set(cited)];
}

/**
 * Read one Agent API reply. The API has no citation list: a source is cited when
 * a `[n]` marker in the answer names the search result with that id, and a result
 * no marker names was only retrieved. Throws AnswerEngineUnobservedError when the
 * reply cannot show that.
 */
export function readPerplexityReply(data: unknown): AnswerEngineObservation {
  const unobserved = (reason: string) => new AnswerEngineUnobservedError("perplexity", reason);
  if (typeof data !== "object" || data === null) throw unobserved("the body is not an object");
  const reply = data as Json;
  if (reply.error) throw unobserved("the reply carries an error");
  if (reply.status !== "completed") {
    throw unobserved(`its status is ${JSON.stringify(reply.status ?? null).slice(0, 40)}`);
  }
  const output = records(reply.output);
  const content = output
    .filter((item) => item.type === "message")
    .flatMap((item) => records(item.content))
    .filter((part) => part.type === "output_text" && typeof part.text === "string")
    .map((part) => part.text as string)
    .join("\n")
    .trim();
  if (!content) throw unobserved("it has no answer text");

  const sources = new Map<number, Set<string>>();
  for (const result of output
    .filter((item) => item.type === "search_results")
    .flatMap((item) => records(item.results))) {
    if (typeof result.id !== "number" || typeof result.url !== "string") continue;
    sources.set(result.id, (sources.get(result.id) ?? new Set()).add(result.url));
  }
  if (sources.size === 0) throw unobserved("it returned no sources");

  const numbers = citedNumbers(content).filter((number) => sources.has(number));
  if (numbers.length === 0) throw unobserved("its answer marks none of its sources");
  const citations = numbers.flatMap((number) => {
    const urls = [...(sources.get(number) ?? [])];
    if (urls.length > 1) throw unobserved(`source ${number} names more than one page`);
    return urls;
  });

  const costUsd = reportedCostUsd(reply);
  return {
    content,
    citations: [...new Set(citations)],
    retrieved: [...new Set([...sources.values()].flatMap((urls) => [...urls]))],
    ...(typeof reply.model === "string" ? { model: reply.model } : {}),
    ...(costUsd === undefined ? {} : { costUsd }),
  };
}

/**
 * Perplexity observation port. Provider identity is intentional: we are asking
 * Perplexity itself what it cites. It observes the Agent API, which is not proof
 * of what a person sees in Perplexity's own app.
 */
export class PerplexityAnswerEnginePort implements AnswerEngineObservationPort {
  readonly engine = "perplexity" as const;

  constructor(private readonly spend: ProviderSpendGate) {}

  isConfigured(): boolean {
    return perplexityKey() !== undefined;
  }

  async observe(query: string, signal?: AbortSignal): Promise<AnswerEngineObservation> {
    const apiKey = perplexityKey();
    if (apiKey === undefined) throw new AnswerEngineNotConfiguredError(this.engine, PERPLEXITY_KEY);
    // Refuses, DAILY_SPEND_CAP=0 included, before anything is sent.
    const reservation = await this.spend.reserve(PERPLEXITY_PATH, PERPLEXITY_RESERVED_USD);
    // Run evidence counts BYPASSES THAT HAPPENED. This is the single sanctioned
    // site where a provider is reached outside @quantum-l9/llm-router, so every
    // invocation is published before the request leaves — an open run recorder
    // therefore reports a non-zero count exactly when one occurred, and reports
    // zero only because none did.
    publishDirectProviderBypass({
      site: BYPASS_SITE,
      engine: this.engine,
      rationale:
        "AEO/GEO measures whether this answer engine cites the client; the engine is the " +
        "measurement subject, so it is observed directly rather than routed.",
    });
    const response = await axios
      .post(
        `https://api.perplexity.ai${PERPLEXITY_PATH}`,
        {
          effort: PERPLEXITY_EFFORT,
          max_output_tokens: PERPLEXITY_MAX_OUTPUT_TOKENS,
          input: query,
        },
        {
          headers: { Authorization: `Bearer ${apiKey}` },
          timeout: 60000,
          signal,
        },
      )
      .catch((error: unknown) => {
        // Refused at the door (key, limit, request): no answer was made. Any other failure
        // may have been billed, so it stays counted as reserved.
        const status = axios.isAxiosError(error) ? (error.response?.status ?? 0) : 0;
        if (status >= 400 && status < 500) this.spend.settle(reservation, 0);
        throw error;
      });
    // Before the reply is read: an answer nothing can be learned from is paid for too.
    const costUsd = reportedCostUsd(response.data);
    if (costUsd !== undefined) this.spend.settle(reservation, costUsd);
    return readPerplexityReply(response.data);
  }
}

/** The observation port for a named answer engine, its calls reserved through `spend`. */
export function getAnswerEnginePort(
  engine: AnswerEngineId,
  spend: ProviderSpendGate,
): AnswerEngineObservationPort {
  if (engine === "perplexity") return new PerplexityAnswerEnginePort(spend);
  throw new Error(`Unsupported answer engine: ${engine}`);
}
