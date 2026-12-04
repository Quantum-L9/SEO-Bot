/* L9_META
 * layer: module
 * role: seo_bot_engine
 * status: active
 */

/**
 * Typed loader for the shared discoverability check contract (campaign 10).
 *
 * Website-Bot owns the contract: rule ids, severities and parameters. SEO-Bot
 * owns only the check logic per obligation and never keeps a private copy of the
 * rules. The loader reads the contract from the configured source and validates
 * it against this schema. Any failure (unconfigured, unreachable, unparseable,
 * schema-invalid, or not covering every obligation the verifier checks) raises
 * `DiscoverabilityContractUnavailableError`: the verifier fails closed and never
 * runs on a guessed rule set.
 */

import { readFile } from "node:fs/promises";
import { z } from "zod";

export const DISCOVERABILITY_OBLIGATIONS = [
  "robots",
  "sitemap",
  "canonical",
  "no_js_html",
  "json_ld",
  "robots_directives",
  "anonymous_access",
  "private_routes",
  "canonical_origin_content",
] as const;

export type DiscoverabilityObligation = (typeof DISCOVERABILITY_OBLIGATIONS)[number];

const ruleSchema = z.object({
  id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/),
  obligation: z.enum(DISCOVERABILITY_OBLIGATIONS),
  severity: z.enum(["blocking", "warning"]),
  description: z.string().min(1),
});

export const discoverabilityContractSchema = z
  .object({
    contract: z.literal("discoverability_contract"),
    version: z.string().regex(/^\d+\.\d+\.\d+$/),
    parameters: z.object({
      min_text_chars: z.number().int().min(1),
      max_pages: z.number().int().min(1).max(500).default(50),
      search_crawler_user_agents: z.array(z.string().min(1)).min(1),
      ai_crawler_user_agents: z.array(z.string().min(1)).min(1),
      login_wall_markers: z.array(z.string().min(1)),
    }),
    rules: z.array(ruleSchema).min(1),
  })
  .superRefine((value, ctx) => {
    const seen = new Set<string>();
    for (const rule of value.rules) {
      if (seen.has(rule.obligation)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["rules"],
          message: `obligation ${rule.obligation} has more than one rule`,
        });
      }
      seen.add(rule.obligation);
    }
    for (const obligation of DISCOVERABILITY_OBLIGATIONS) {
      if (!seen.has(obligation)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["rules"],
          message: `obligation ${obligation} has no rule; coverage cannot be established`,
        });
      }
    }
  });

export type DiscoverabilityContract = z.infer<typeof discoverabilityContractSchema>;
export type DiscoverabilityRule = DiscoverabilityContract["rules"][number];

export class DiscoverabilityContractUnavailableError extends Error {
  readonly code = "DISCOVERABILITY_CONTRACT_UNAVAILABLE";

  constructor(
    readonly source: string | undefined,
    reason: string,
  ) {
    super(`discoverability contract unavailable (${source ?? "unconfigured"}): ${reason}`);
    this.name = "DiscoverabilityContractUnavailableError";
  }
}

export interface ContractLoaderDeps {
  fetchImpl?: typeof fetch;
  readFileImpl?: (path: string) => Promise<string>;
}

/** Parses and validates a contract document. Throws on any defect. */
export function parseDiscoverabilityContract(
  raw: string,
  source: string | undefined,
): DiscoverabilityContract {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch (error) {
    throw new DiscoverabilityContractUnavailableError(
      source,
      `not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const parsed = discoverabilityContractSchema.safeParse(json);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`);
    throw new DiscoverabilityContractUnavailableError(source, issues.join("; "));
  }
  return parsed.data;
}

async function readSource(source: string, deps: ContractLoaderDeps): Promise<string> {
  if (source.startsWith("https://")) {
    const fetchImpl = deps.fetchImpl ?? fetch;
    const response = await fetchImpl(source, { signal: AbortSignal.timeout(15_000) });
    if (!response.ok) {
      throw new DiscoverabilityContractUnavailableError(source, `HTTP ${response.status}`);
    }
    return response.text();
  }
  if (source.startsWith("file://") || source.startsWith("/")) {
    const path = source.startsWith("file://") ? new URL(source).pathname : source;
    const readImpl = deps.readFileImpl ?? ((p: string) => readFile(p, "utf8"));
    return readImpl(path);
  }
  throw new DiscoverabilityContractUnavailableError(
    source,
    "source must be an https:// URL or an absolute file path",
  );
}

/**
 * Loads the contract from `source` (DISCOVERABILITY_CONTRACT_SOURCE). An https
 * source should be pinned to a commit of Website-Bot's contract file.
 */
export async function loadDiscoverabilityContract(
  source: string | undefined,
  deps: ContractLoaderDeps = {},
): Promise<DiscoverabilityContract> {
  if (!source) {
    throw new DiscoverabilityContractUnavailableError(source, "no source configured");
  }
  let raw: string;
  try {
    raw = await readSource(source, deps);
  } catch (error) {
    if (error instanceof DiscoverabilityContractUnavailableError) throw error;
    throw new DiscoverabilityContractUnavailableError(
      source,
      error instanceof Error ? error.message : String(error),
    );
  }
  return parseDiscoverabilityContract(raw, source);
}

export function ruleFor(
  contract: DiscoverabilityContract,
  obligation: DiscoverabilityObligation,
): DiscoverabilityRule {
  const rule = contract.rules.find((r) => r.obligation === obligation);
  // The schema guarantees coverage; this guards a contract built without it.
  if (!rule) {
    throw new DiscoverabilityContractUnavailableError(undefined, `no rule for ${obligation}`);
  }
  return rule;
}
