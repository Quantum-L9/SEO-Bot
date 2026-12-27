/* L9_META
 * layer: module
 * role: seo_bot_engine
 * status: active
 */

/**
 * What a client site declares for discoverability: Website-Bot's site spec
 * format (`l9.discoverability-site-spec/v1`, DISCOVERABILITY_SPEC.md), stored
 * per client in `clients.config.discoverability`. SEO-Bot adds two optional
 * fields of its own, `search_console_property` and `capabilities`, which the
 * check contract does not read.
 */

import { createHash } from "node:crypto";
import { canonicalJson } from "@quantum-l9/bot-interop";
import { z } from "zod";
import { bareHost, FORMER_ADDRESSES_KEY, formerHosts } from "../../services/client-host.js";

export const SITE_SPEC_SCHEMA_ID = "l9.discoverability-site-spec/v1";

const pageSchema = z.object({
  path: z.string().startsWith("/"),
  indexable: z.boolean(),
  protected: z.boolean().optional().default(false),
  /** Access mechanism a private page relies on (site spec 1.1.0); informational in URL mode. */
  access: z.string().min(1).optional(),
});

const factsSchema = z.record(z.string(), z.unknown());

export const siteSpecSchema = z
  .object({
    schema: z.literal(SITE_SPEC_SCHEMA_ID),
    origin: z.string().url(),
    pages: z.array(pageSchema).min(1),
    organization: factsSchema.optional().default({}),
    website: factsSchema.optional().default({}),
    blocked_crawlers: z.array(z.string().min(1)).optional().default([]),
    // SEO-Bot extensions (ignored by the check contract)
    search_console_property: z.string().min(1).optional(),
    /** Other hosts the client owns (site spec `aliases`). */
    aliases: z.array(z.string().min(1)).optional().default([]),
    capabilities: z.record(z.string(), z.boolean()).optional().default({}),
  })
  .superRefine((spec, ctx) => {
    const origin = new URL(spec.origin);
    if (origin.origin !== spec.origin.replace(/\/$/, "")) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["origin"],
        message: "must be a bare origin",
      });
    }
    const paths = new Set<string>();
    for (const page of spec.pages) {
      if (paths.has(page.path)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["pages"],
          message: `duplicate ${page.path}`,
        });
      }
      paths.add(page.path);
      if (page.protected && page.indexable) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["pages"],
          message: `${page.path} cannot be both protected and indexable`,
        });
      }
    }
  });

export type SiteSpec = z.infer<typeof siteSpecSchema>;
export type SitePage = SiteSpec["pages"][number];

export class SiteSpecUnavailableError extends Error {
  readonly code = "DISCOVERABILITY_SITE_SPEC_UNAVAILABLE";
  constructor(reason: string) {
    super(`discoverability site spec unavailable: ${reason}`);
    this.name = "SiteSpecUnavailableError";
  }
}

function discoverabilityBlock(clientConfig: unknown): unknown {
  return typeof clientConfig === "object" && clientConfig !== null
    ? (clientConfig as Record<string, unknown>).discoverability
    : undefined;
}

/**
 * The site spec a client's config declares: `discoverability.site_spec` when
 * registration stored one from the Website-Bot handoff, otherwise the legacy
 * hand-written block, which is itself the spec. SEO-Bot's own fields set on
 * the outer block (`search_console_property`, `capabilities`) are operator
 * configuration and override the stored spec, so re-registration never drops
 * them.
 */
const SEO_BOT_EXTENSIONS = ["search_console_property", "capabilities"] as const;

function declaredSpec(block: unknown): unknown {
  if (typeof block !== "object" || block === null || !("site_spec" in block)) return block;
  const outer = block as Record<string, unknown>;
  const spec = outer.site_spec;
  if (typeof spec !== "object" || spec === null || Array.isArray(spec)) return spec;
  const extensions = Object.fromEntries(
    SEO_BOT_EXTENSIONS.filter((key) => outer[key] !== undefined).map((key) => [key, outer[key]]),
  );
  return { ...spec, ...extensions };
}

/** Validates one site spec with the loader's own schema; the issues name every failure. */
export function parseSiteSpec(value: unknown): SiteSpec {
  const parsed = siteSpecSchema.safeParse(value);
  if (!parsed.success) {
    throw new SiteSpecUnavailableError(
      parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "),
    );
  }
  return parsed.data;
}

/** Parses `clientConfig.discoverability`. Throws when absent or invalid: the verifier fails closed. */
export function siteSpecFromClient(clientConfig: unknown): SiteSpec {
  const block = discoverabilityBlock(clientConfig);
  if (block === undefined)
    throw new SiteSpecUnavailableError("clientConfig.discoverability is not declared");
  const parsed = siteSpecSchema.safeParse(declaredSpec(block));
  if (!parsed.success) {
    throw new SiteSpecUnavailableError(
      parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "),
    );
  }
  return parsed.data;
}

/**
 * Production origin and declared host aliases for monitoring. Falls back to
 * https://<domain> with no aliases when no valid site spec is declared, since
 * rank and citation monitoring need only the origin. A spec still written for
 * the provisional address a site has moved away from names no production origin
 * either; its aliases stand.
 */
export function monitoringTargetFromClient(
  clientDomain: string,
  clientConfig: unknown,
): { productionOrigin: string; hostAliases: string[] } {
  try {
    const spec = siteSpecFromClient(clientConfig);
    const { origin } = new URL(spec.origin);
    const former = (clientConfig as Record<string, unknown>)[FORMER_ADDRESSES_KEY];
    const moved = formerHosts(former).includes(bareHost(origin) ?? "");
    return {
      productionOrigin: moved ? `https://${clientDomain}` : origin,
      hostAliases: spec.aliases.map((h) => h.toLowerCase()),
    };
  } catch {
    return { productionOrigin: `https://${clientDomain}`, hostAliases: [] };
  }
}

/** The four discoverability capabilities, each enabled per client and off by default. */
export const DISCOVERABILITY_CAPABILITIES = [
  "verify",
  "submit",
  "rank_monitor",
  "citation_monitor",
] as const;

export type DiscoverabilityCapability = (typeof DISCOVERABILITY_CAPABILITIES)[number];

/**
 * True only when `clientConfig.discoverability.capabilities[capability] === true`.
 * Read from the raw block, so a client with an incomplete site spec can still
 * be gated (and a monitor that needs no full spec can run). Anything else is off.
 */
export function capabilityEnabled(
  clientConfig: unknown,
  capability: DiscoverabilityCapability,
): boolean {
  const block = discoverabilityBlock(clientConfig);
  if (typeof block !== "object" || block === null) return false;
  const capabilities = (block as Record<string, unknown>).capabilities;
  if (typeof capabilities !== "object" || capabilities === null) return false;
  return (capabilities as Record<string, unknown>)[capability] === true;
}

/**
 * A handoff's `discoverability_site_spec` (bot-interop 1.9.0
 * `DiscoverabilitySiteSpecV1`) as the loader's schema parses it: the v1 spec,
 * without SEO-Bot's `capabilities`.
 */
export type HandoffDiscoverabilitySiteSpec = Omit<SiteSpec, "capabilities">;

export interface HandoffSiteSpecChange {
  previous_digest: string;
  digest: string;
  contract_id: string;
  changed_at: string;
}

/**
 * The `clientConfig.discoverability` block for a handoff that carries a site
 * spec, merged over the client's existing block. The spec is validated with
 * the loader's own schema (throws SiteSpecUnavailableError, so registration
 * fails closed before writing anything). `capabilities.verify` is switched on;
 * every other capability keeps its existing value, so submission and the
 * monitors stay off until an operator enables them. A spec whose digest
 * differs from the stored one records the change.
 */
/** Validates a handoff's site spec with the loader's schema; throws SiteSpecUnavailableError. */
export function validateHandoffSiteSpec(raw: unknown): HandoffDiscoverabilitySiteSpec {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new SiteSpecUnavailableError("discoverability_site_spec must be an object");
  }
  if ("capabilities" in raw) {
    throw new SiteSpecUnavailableError(
      "discoverability_site_spec.capabilities is not part of the handoff site spec; capabilities are enabled per client",
    );
  }
  const { capabilities: _defaulted, ...spec } = parseSiteSpec(raw);
  return spec;
}

export function discoverabilityFromHandoff(
  raw: unknown,
  existingBlock: unknown,
  contract: { contractId: string; emittedAt: string },
): {
  block: Record<string, unknown>;
  origin: string;
  digest: string;
  change: HandoffSiteSpecChange | null;
} {
  const spec = validateHandoffSiteSpec(raw);
  const digest = createHash("sha256").update(canonicalJson(spec)).digest("hex");
  const existing =
    typeof existingBlock === "object" && existingBlock !== null && !Array.isArray(existingBlock)
      ? (existingBlock as Record<string, unknown>)
      : {};
  const previous = typeof existing.site_spec_digest === "string" ? existing.site_spec_digest : null;
  const change: HandoffSiteSpecChange | null =
    previous !== null && previous !== digest
      ? {
          previous_digest: previous,
          digest,
          contract_id: contract.contractId,
          changed_at: contract.emittedAt,
        }
      : null;
  const capabilities =
    typeof existing.capabilities === "object" && existing.capabilities !== null
      ? (existing.capabilities as Record<string, unknown>)
      : {};
  return {
    block: {
      ...existing,
      site_spec: spec,
      site_spec_digest: digest,
      site_spec_contract_id: contract.contractId,
      capabilities: { ...capabilities, verify: true },
      ...(change ? { site_spec_change: change } : {}),
    },
    origin: spec.origin,
    digest,
    change,
  };
}
