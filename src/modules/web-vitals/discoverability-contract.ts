/* L9_META
 * layer: module
 * role: seo_bot_engine
 * status: active
 */

/**
 * Typed loader for the shared discoverability check contract (campaign 10).
 *
 * Website-Bot owns the contract (`contracts/discoverability_check_contract.json`,
 * schema `l9.discoverability-check-contract/v1`): check ids, requirements, the
 * crawler set, JSON-LD types and thresholds. SEO-Bot owns only the check logic
 * per id and never keeps a private copy of the rules at runtime. The loader
 * reads the contract from configuration and validates it. Every defect
 * (unconfigured, unreachable, unparseable, wrong schema id, unsupported major
 * version, schema-invalid, or missing a check this verifier implements) raises
 * `DiscoverabilityContractUnavailableError`: the verifier fails closed.
 */

import { readFile } from "node:fs/promises";
import { z } from "zod";
import { guardedFetch, type HostLookup, hostSet } from "../../services/outbound-guard.js";

export const CONTRACT_SCHEMA_ID = "l9.discoverability-check-contract/v1";
export const SUPPORTED_CONTRACT_MAJOR = 1;
/**
 * Lowest accepted version. 1.0.0 is refused: its `protected.kept` let noindex
 * count as access protection, which operator acceptance rejected; 1.1.0 splits
 * it into `protected.access_denied` and `protected.not_listed` and adds
 * `noindex.respected`. Reporting 1.1.0 semantics under 1.0.0 ids would misstate
 * which criteria were applied, so the loader fails closed instead.
 */
export const MIN_CONTRACT_MINOR = 1;

/** Check ids this verifier implements, in `url` mode. */
export const IMPLEMENTED_CHECK_IDS = [
  "robots.present",
  "robots.allows_crawlers",
  "robots.names_sitemap",
  "sitemap.present",
  "sitemap.urls_on_origin",
  "sitemap.exact_indexable_set",
  "page.public_200",
  "page.no_login_wall",
  "page.canonical",
  "page.indexing_directives",
  "page.no_js_content",
  "jsonld.valid",
  "jsonld.required_types",
  "jsonld.facts",
  "noindex.respected",
  "protected.access_denied",
  "protected.not_listed",
] as const;

export type CheckId = (typeof IMPLEMENTED_CHECK_IDS)[number];

const checkSchema = z.object({
  id: z.string().min(1),
  class: z.string().min(1),
  scope: z.enum(["site", "page"]),
  modes: z.array(z.string().min(1)).min(1),
  requirement: z.string().min(1),
  rejects: z.array(z.string()),
});

export const discoverabilityContractSchema = z
  .object({
    schema: z.literal(CONTRACT_SCHEMA_ID),
    version: z.string().regex(/^\d+\.\d+\.\d+$/),
    owner: z.string().min(1),
    crawlers: z
      .array(
        z.object({
          token: z.string().min(1),
          operator: z.string().min(1),
          kind: z.enum(["search", "ai"]),
        }),
      )
      .min(1),
    jsonld: z.object({
      required_types: z.array(z.string().min(1)).min(1),
      organization_types: z.array(z.string().min(1)).min(1),
      fact_properties: z.array(z.string().min(1)),
    }),
    thresholds: z.object({ min_body_text_chars: z.number().int().min(1) }),
    // Only a 4xx refusal can count as access protection. A 2xx serves the page
    // and a 3xx is judged by where it leads, so neither may be declared here.
    protected_statuses: z.array(z.number().int().min(400).max(499)).min(1),
    checks: z.array(checkSchema).min(1),
  })
  .superRefine((value, ctx) => {
    const [major, minor] = value.version.split(".").map(Number);
    if (major !== SUPPORTED_CONTRACT_MAJOR || (minor ?? 0) < MIN_CONTRACT_MINOR) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["version"],
        message: `version ${value.version} is not supported (need ${SUPPORTED_CONTRACT_MAJOR}.x with x >= ${MIN_CONTRACT_MINOR})`,
      });
    }
    const byId = new Map(value.checks.map((c) => [c.id, c]));
    if (byId.size !== value.checks.length) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["checks"],
        message: "duplicate check id",
      });
    }
    for (const id of IMPLEMENTED_CHECK_IDS) {
      const check = byId.get(id);
      if (!check?.modes.includes("url")) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["checks"],
          message: `check ${id} is absent or not declared for url mode; coverage cannot be established`,
        });
      }
    }
  });

export type DiscoverabilityContract = z.infer<typeof discoverabilityContractSchema>;

/** Contract checks this verifier does not implement: each becomes a NOT_RUN finding. */
export function unsupportedChecks(contract: DiscoverabilityContract): string[] {
  const known = new Set<string>(IMPLEMENTED_CHECK_IDS);
  return contract.checks.map((c) => c.id).filter((id) => !known.has(id));
}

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
  lookup?: HostLookup;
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
    // The configured source host is the only destination; redirects are not followed.
    const response = await guardedFetch(
      source,
      { redirect: "manual", signal: AbortSignal.timeout(15_000) },
      {
        allowedHosts: hostSet([new URL(source).hostname]),
        fetchImpl: deps.fetchImpl,
        lookup: deps.lookup,
      },
    );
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
 * source should be pinned to a Website-Bot commit, not a branch.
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
