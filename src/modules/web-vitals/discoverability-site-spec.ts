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

import { z } from "zod";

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

/** Parses `clientConfig.discoverability`. Throws when absent or invalid: the verifier fails closed. */
export function siteSpecFromClient(clientConfig: unknown): SiteSpec {
  const block = discoverabilityBlock(clientConfig);
  if (block === undefined)
    throw new SiteSpecUnavailableError("clientConfig.discoverability is not declared");
  const parsed = siteSpecSchema.safeParse(block);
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
 * rank and citation monitoring need only the origin.
 */
export function monitoringTargetFromClient(
  clientDomain: string,
  clientConfig: unknown,
): { productionOrigin: string; hostAliases: string[] } {
  try {
    const spec = siteSpecFromClient(clientConfig);
    return {
      productionOrigin: new URL(spec.origin).origin,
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
