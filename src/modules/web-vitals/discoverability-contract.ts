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
 * per id. The rules themselves are Website-Bot's file, byte for byte: shipped
 * beside this module and held to its digest (ADR-0020 amendment 3), or read from
 * the configured URL or path. The loader validates it either way. Every defect
 * (unconfigured, unreachable, altered, unparseable, wrong schema id, unsupported
 * version, schema-invalid, or missing a check this verifier implements) raises
 * `DiscoverabilityContractUnavailableError`: the verifier fails closed.
 *
 * Versions 1.1.0, 1.2.0 and 1.3.0 are accepted, nothing else. 1.2.0 adds the
 * seven transport ids SEO-Bot's transport surveillance module (#213) evaluates,
 * two of them surveillance-mode, and a `transport` threshold block. 1.3.0 makes
 * `transport.hsts` required instead of record-only. Every check id
 * a contract declares must be one this verifier implements or maps to that
 * module; any other id fails closed with `DiscoverabilityContractUnmappedCheckError`,
 * never a silent not-run (campaign 10, contract 1.2.0 adoption).
 */

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { guardedFetch, type HostLookup, hostSet } from "../../services/outbound-guard.js";
import {
  MAX_ENFORCEMENT_HOPS,
  TRANSPORT_CHECK_IDS,
  type TransportCheckId,
} from "./transport-checks.js";

export const CONTRACT_SCHEMA_ID = "l9.discoverability-check-contract/v1";

/** The value of DISCOVERABILITY_CONTRACT_SOURCE that names the contract shipped with this build. */
export const BUNDLED_CONTRACT_SOURCE = "bundled";
/**
 * Website-Bot's file, unchanged. To move to a newer one, copy it from a commit of Website-Bot's
 * main and change `commit` and `sha256` with it; never edit the copy.
 */
export const BUNDLED_CONTRACT = {
  file: new URL("./discoverability_check_contract.json", import.meta.url),
  repository: "Quantum-L9/Website-Bot",
  path: "contracts/discoverability_check_contract.json",
  commit: "9a7958e56793643ba903ebaa3fa9e4decf5baf6e",
  sha256: "0157fb20309979c6003ca39a9be96874bd816e2eb30e14608666fb9c469f28cc",
} as const;
/**
 * The contract versions this verifier implements, exactly. 1.0.0 is refused:
 * its `protected.kept` let noindex count as access protection, which operator
 * acceptance rejected; 1.1.0 splits it into `protected.access_denied` and
 * `protected.not_listed` and adds `noindex.respected`. 1.2.0 adds the transport
 * ids. 1.3.0 changes one criterion: `transport.hsts` fails without a max-age of
 * at least one year. Any other version (a later minor included) may change what
 * an id means, so the loader fails closed instead of reporting under criteria it
 * never read.
 */
export const SUPPORTED_CONTRACT_VERSIONS = ["1.1.0", "1.2.0", "1.3.0"] as const;

/**
 * The shortest HSTS max-age, in seconds, `transport.hsts` accepts per contract
 * version; null is record-only. The contract states the number only in the
 * check's requirement prose, not in its `transport` block, so it is pinned here
 * to the exact version that carries it. A new version must declare its own.
 */
const HSTS_MIN_MAX_AGE_SECONDS: Record<
  (typeof SUPPORTED_CONTRACT_VERSIONS)[number],
  number | null
> = { "1.1.0": null, "1.2.0": null, "1.3.0": 31_536_000 };

/** Transport ids a contract may declare: each maps to the transport surveillance module. */
export const MAPPED_TRANSPORT_CHECK_IDS: readonly TransportCheckId[] =
  Object.values(TRANSPORT_CHECK_IDS);

/** Contract mode of a stateful check the surveillance module evaluates with its history. */
export const SURVEILLANCE_MODE = "surveillance";

/** The ids the transport module evaluates statefully, with its last-seen certificates. */
const STATEFUL_TRANSPORT_IDS: ReadonlySet<string> = new Set([
  TRANSPORT_CHECK_IDS.certificateExpiry,
  TRANSPORT_CHECK_IDS.certificateChanged,
]);

/** The redirect statuses the transport module accepts as permanent. */
const MODULE_REDIRECT_STATUSES = [301, 308];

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
    /** 1.2.0: thresholds of the transport checks. */
    transport: z
      .object({
        redirect_statuses: z.array(z.number().int().min(300).max(399)).min(1),
        max_https_redirect_hops: z.number().int().min(1),
        certificate_expiry_warn_days: z.number().int().min(1),
        certificate_expiry_critical_days: z.number().int().min(0),
      })
      .optional(),
    checks: z.array(checkSchema).min(1),
  })
  .superRefine((value, ctx) => {
    if (!(SUPPORTED_CONTRACT_VERSIONS as readonly string[]).includes(value.version)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["version"],
        message: `version ${value.version} is not supported (supported: ${SUPPORTED_CONTRACT_VERSIONS.join(", ")})`,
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

/** Contract check ids this verifier neither implements nor maps to the transport module. */
export function unmappedChecks(contract: Pick<DiscoverabilityContract, "checks">): string[] {
  const known = new Set<string>([...IMPLEMENTED_CHECK_IDS, ...MAPPED_TRANSPORT_CHECK_IDS]);
  return contract.checks.map((c) => c.id).filter((id) => !known.has(id));
}

/** The transport checks a contract declares, by id, with their modes. */
export function contractTransportChecks(
  contract: Pick<DiscoverabilityContract, "checks">,
): Map<TransportCheckId, { surveillance: boolean }> {
  const mapped = new Set<string>(MAPPED_TRANSPORT_CHECK_IDS);
  return new Map(
    contract.checks
      .filter((c) => mapped.has(c.id))
      .map((c) => [
        c.id as TransportCheckId,
        { surveillance: c.modes.includes(SURVEILLANCE_MODE) },
      ]),
  );
}

/** The HSTS max-age the contract requires, or null when it only records the header. */
export function contractHstsMinMaxAge(
  contract: Pick<DiscoverabilityContract, "version">,
): number | null {
  const byVersion: Record<string, number | null | undefined> = HSTS_MIN_MAX_AGE_SECONDS;
  return byVersion[contract.version] ?? null;
}

export class DiscoverabilityContractUnavailableError extends Error {
  readonly code: string = "DISCOVERABILITY_CONTRACT_UNAVAILABLE";

  constructor(
    readonly source: string | undefined,
    reason: string,
  ) {
    super(`discoverability contract unavailable (${source ?? "unconfigured"}): ${reason}`);
    this.name = "DiscoverabilityContractUnavailableError";
  }
}

/**
 * The contract declares a check id this verifier can neither run nor map to
 * the transport module. Fails closed by name: reporting it not-run would fail
 * every client silently, and passing it would claim coverage that does not exist.
 */
export class DiscoverabilityContractUnmappedCheckError extends DiscoverabilityContractUnavailableError {
  override readonly code = "DISCOVERABILITY_CONTRACT_UNMAPPED_CHECK";

  constructor(
    source: string | undefined,
    readonly checkIds: string[],
  ) {
    super(source, `check id(s) this SEO-Bot version cannot map: ${checkIds.join(", ")}`);
    this.name = "DiscoverabilityContractUnmappedCheckError";
  }
}

/**
 * Every structural rule a parsed contract must meet beyond its schema: no
 * unmapped id; a declared transport check has the transport block, with
 * redirect rules the transport module applies; a surveillance-mode id is one
 * the module evaluates with its history; a version that requires HSTS declares
 * its check, or the report could pass while the transport run fails. Throws by name.
 */
export function assertContractMappable(
  contract: DiscoverabilityContract,
  source: string | undefined,
): void {
  const unmapped = unmappedChecks(contract);
  if (unmapped.length > 0) throw new DiscoverabilityContractUnmappedCheckError(source, unmapped);
  const transport = contractTransportChecks(contract);
  if (contractHstsMinMaxAge(contract) !== null && !transport.has(TRANSPORT_CHECK_IDS.hsts)) {
    throw new DiscoverabilityContractUnavailableError(
      source,
      `version ${contract.version} requires HSTS but declares no ${TRANSPORT_CHECK_IDS.hsts} check`,
    );
  }
  if (transport.size === 0) return;
  for (const [id, { surveillance }] of transport) {
    if (surveillance && !STATEFUL_TRANSPORT_IDS.has(id)) {
      throw new DiscoverabilityContractUnmappedCheckError(source, [`${id} (surveillance mode)`]);
    }
  }
  const block = contract.transport;
  if (!block) {
    throw new DiscoverabilityContractUnavailableError(
      source,
      "the contract declares transport checks but no transport thresholds block",
    );
  }
  const statuses = [...block.redirect_statuses].sort((a, b) => a - b).join(",");
  if (statuses !== MODULE_REDIRECT_STATUSES.join(",")) {
    throw new DiscoverabilityContractUnavailableError(
      source,
      `transport.redirect_statuses ${statuses} differ from the ${MODULE_REDIRECT_STATUSES.join("/")} the transport module applies`,
    );
  }
  if (block.max_https_redirect_hops !== MAX_ENFORCEMENT_HOPS) {
    throw new DiscoverabilityContractUnavailableError(
      source,
      `transport.max_https_redirect_hops ${block.max_https_redirect_hops} differs from the ${MAX_ENFORCEMENT_HOPS} the transport module applies`,
    );
  }
  if (block.certificate_expiry_critical_days >= block.certificate_expiry_warn_days) {
    throw new DiscoverabilityContractUnavailableError(
      source,
      "transport.certificate_expiry_critical_days must be below certificate_expiry_warn_days",
    );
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
  assertContractMappable(parsed.data, source);
  return parsed.data;
}

async function readSource(source: string, deps: ContractLoaderDeps): Promise<string> {
  const readImpl = deps.readFileImpl ?? ((p: string) => readFile(p, "utf8"));
  if (source === BUNDLED_CONTRACT_SOURCE) {
    const raw = await readImpl(fileURLToPath(BUNDLED_CONTRACT.file));
    const found = createHash("sha256").update(raw).digest("hex");
    if (found !== BUNDLED_CONTRACT.sha256) {
      throw new DiscoverabilityContractUnavailableError(
        source,
        `the shipped file has SHA-256 ${found}, not ${BUNDLED_CONTRACT.sha256}`,
      );
    }
    return raw;
  }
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
    return readImpl(path);
  }
  throw new DiscoverabilityContractUnavailableError(
    source,
    `source must be "${BUNDLED_CONTRACT_SOURCE}", an https:// URL or an absolute file path`,
  );
}

/**
 * Loads the contract from `source` (DISCOVERABILITY_CONTRACT_SOURCE). `bundled` needs no
 * network. An https source should be pinned to a Website-Bot commit, not a branch.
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
