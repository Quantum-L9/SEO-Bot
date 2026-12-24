import { createHash } from "node:crypto";
import { assertClientGeographyV1, type ClientGeographyV1 } from "./geography.js";

export const WEBSITE_FACTORY_HANDOFF_PROTOCOL = "l9.website-factory.handoff" as const;
export const WEBSITE_FACTORY_HANDOFF_VERSION = "3.0" as const;
export const DEFAULT_MANAGED_MANIFEST_PATH = ".l9/generated-manifest.json";
export const DEFAULT_REQUIRED_PATHS = [
  DEFAULT_MANAGED_MANIFEST_PATH,
  "src/pages/index.astro",
] as const;

export type KeywordPriority = "critical" | "high" | "medium" | "low";

/** Schema id of the discoverability site spec (Website-Bot DISCOVERABILITY_SPEC.md). */
export const DISCOVERABILITY_SITE_SPEC_SCHEMA = "l9.discoverability-site-spec/v1" as const;

/**
 * The discoverability site spec, exactly `l9.discoverability-site-spec/v1`
 * (SEO-Bot src/modules/web-vitals/discoverability-site-spec.ts reads the same
 * shape). Added in 1.9.0, additive: the spec Website-Bot's discoverability
 * gate judged, handed to SEO-Bot so its verifier judges the same one. SEO-Bot's
 * own extensions (search_console_property, capabilities) are not part of it.
 */
export interface DiscoverabilitySiteSpecV1 {
  schema: typeof DISCOVERABILITY_SITE_SPEC_SCHEMA;
  /** Bare https production origin, no path. */
  origin: string;
  pages: Array<{
    path: string;
    indexable: boolean;
    protected?: boolean;
    /** Access mechanism of a private page that ships in the artifact. */
    access?: string;
  }>;
  organization?: Record<string, unknown>;
  website?: Record<string, unknown>;
  blocked_crawlers?: string[];
  /** Other hosts the site serves or redirects through. */
  aliases?: string[];
}

/** How `release.routes[].content_digest` is computed (Website-Bot owns the recipe). */
export const ROUTE_CONTENT_DIGEST_SCHEMA = "l9.route-content-digest/v1" as const;
export const MAX_IMPROVEMENT_REFS = 50;
const MAX_RELEASE_ROUTES = 500;

/** A proposal this release contains, as imported (improvement-proposal.ts). */
export interface ImprovementRef {
  proposal_id: string;
  payload_digest: string;
}

/** 1.10.0, additive: what the host reported about the release, and what each page holds. */
export interface HandoffRelease {
  /** The target the host reported, not the one that was asked for. */
  target: "production" | "preview";
  /** When the host reported the deployment ready. */
  ready_at: string;
  content_digest_schema: typeof ROUTE_CONTENT_DIGEST_SCHEMA;
  /** One entry per page; the digest is stable across builds of unchanged content. */
  routes: Array<{ path: string; content_digest: string }>;
}

/** 1.10.0, additive: where the site sends analytics. It never carries a key. */
export interface HandoffAnalytics {
  provider: "posthog";
  /** The numeric project id. */
  project_id: string;
  /** Bare https origin. A record only: SEO-Bot queries its own configured address. */
  ingestion_host: string;
}

export interface WebsiteFactoryHandoffV3 {
  protocol: typeof WEBSITE_FACTORY_HANDOFF_PROTOCOL;
  schema_version: typeof WEBSITE_FACTORY_HANDOFF_VERSION;
  contract_id: string;
  emitted_at: string;
  client: {
    id: string;
    domain: string;
    name: string;
    industry: string;
    city?: string;
    state?: string;
  };
  seo: {
    target_keywords: Array<{
      keyword: string;
      priority: KeywordPriority;
      /** 1.11.0, additive: route path of the page the specification wrote the keyword for. */
      target_page?: string;
    }>;
    competitor_urls: string[];
  };
  site: {
    repository: {
      provider: "github";
      full_name: string;
      repository_id?: string;
      branch: string;
      commit_sha: string;
      source_digest: string;
      managed_manifest_path: string;
      editable_root: "src/pages";
      page_path_strategy: "directory-index-astro";
    };
    deployment: {
      provider: "vercel";
      project_id: string;
      deployment_id: string;
      deployment_url: string;
      state: "READY";
      requested_commit_sha: string;
      observed_commit_sha: string;
    };
    maintenance: {
      enabled: true;
      transport: "github-contents-api";
      github_credential_ref: string;
      vercel_deploy_hook_ref?: string;
      required_paths: string[];
    };
  };
  /** 1.9.0, additive: the discoverability site spec the release was gated against. */
  discoverability_site_spec?: DiscoverabilitySiteSpecV1;
  release?: HandoffRelease;
  /** 1.10.0, additive: the accepted proposals this release contains. Needs `release`. */
  improvement_refs?: ImprovementRef[];
  analytics?: HandoffAnalytics;
  /**
   * 1.11.0, additive: where the client does business, as the operator declared
   * it. `client.city` and `client.state` stay as they were for older readers.
   */
  geography?: ClientGeographyV1;
  proof: {
    receipt_id: string;
    receipt_status: "succeeded";
    source_digest: string;
    dist_digest: string;
    local_build_status: "passed";
    publication_status: "passed";
    deployment_status: "passed";
  };
  integrity: {
    algorithm: "sha256";
    payload_digest: string;
  };
}

export type WebsiteFactoryHandoffPayload = Omit<WebsiteFactoryHandoffV3, "integrity">;

const SHA1 = /^[a-f0-9]{40}$/;
const SHA256 = /^[a-f0-9]{64}$/;
const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const ENV_REFERENCE = /^env:\/\/[A-Z][A-Z0-9_]*$/;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const UTC_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;

/** An existing instant written as a UTC ISO timestamp. */
export function isUtcInstant(value: unknown): value is string {
  if (typeof value !== "string" || !UTC_INSTANT.test(value)) return false;
  const parsed = Date.parse(value);
  // Date.parse rolls 2026-02-30 over to March; the round trip refuses it.
  return (
    !Number.isNaN(parsed) && new Date(parsed).toISOString().slice(0, 19) === value.slice(0, 19)
  );
}

/** "/" or "/a/b": a path without trailing slash, query, fragment or white space. */
export function isRoutePath(value: unknown): value is string {
  return typeof value === "string" && (value === "/" || /^(\/[^\s/?#\\]+)+$/.test(value));
}

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([, child]) => child !== undefined)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, child]) => [key, stableValue(child)]),
    );
  }
  return value;
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(stableValue(value));
}

export function digestHandoffPayload(payload: WebsiteFactoryHandoffPayload): string {
  return createHash("sha256").update(canonicalJson(payload)).digest("hex");
}

export function sealWebsiteFactoryHandoff(
  payload: WebsiteFactoryHandoffPayload,
): WebsiteFactoryHandoffV3 {
  const contract: WebsiteFactoryHandoffV3 = {
    ...payload,
    integrity: { algorithm: "sha256", payload_digest: digestHandoffPayload(payload) },
  };
  assertWebsiteFactoryHandoffV3(contract);
  return contract;
}

function assertHandoffIdentity(contract: WebsiteFactoryHandoffV3): void {
  if (
    contract.protocol !== WEBSITE_FACTORY_HANDOFF_PROTOCOL ||
    contract.schema_version !== WEBSITE_FACTORY_HANDOFF_VERSION
  ) {
    throw new Error("unsupported handoff protocol or version");
  }
  if (
    !contract.contract_id ||
    !contract.client?.id ||
    !contract.client?.domain ||
    !contract.client?.name ||
    !contract.client?.industry
  ) {
    throw new Error("handoff identity is incomplete");
  }
  if (Number.isNaN(Date.parse(contract.emitted_at)))
    throw new Error("emitted_at must be an ISO timestamp");
  try {
    new URL(`https://${contract.client.domain}`);
  } catch {
    throw new Error("client.domain is invalid");
  }
}

function assertHandoffSeo(contract: WebsiteFactoryHandoffV3): void {
  if (
    !Array.isArray(contract.seo?.target_keywords) ||
    contract.seo.target_keywords.length === 0 ||
    contract.seo.target_keywords.some((item) => !item.keyword?.trim())
  ) {
    throw new Error("seo.target_keywords must contain at least one non-empty keyword");
  }
  for (const { target_page } of contract.seo.target_keywords)
    if (target_page !== undefined && !isRoutePath(target_page))
      throw new Error("seo.target_keywords[].target_page must be a route path");
  if (!Array.isArray(contract.seo.competitor_urls))
    throw new Error("seo.competitor_urls must be an array");
  for (const url of contract.seo.competitor_urls) {
    try {
      new URL(url);
    } catch {
      throw new Error("seo.competitor_urls contains an invalid URL");
    }
  }
}

function assertHandoffSite(contract: WebsiteFactoryHandoffV3): void {
  if (!REPOSITORY.test(contract.site?.repository?.full_name ?? ""))
    throw new Error("site.repository.full_name must be owner/repo");
  if (!SHA1.test(contract.site.repository.commit_sha))
    throw new Error("site.repository.commit_sha must be a lowercase 40-character SHA");
  if (
    !SHA256.test(contract.site.repository.source_digest) ||
    !SHA256.test(contract.proof?.source_digest ?? "") ||
    !SHA256.test(contract.proof?.dist_digest ?? "")
  ) {
    throw new Error("handoff digests must be lowercase SHA-256 hex");
  }
  if (!ENV_REFERENCE.test(contract.site.maintenance.github_credential_ref))
    throw new Error("github_credential_ref must be env://NAME");
  if (
    contract.site.maintenance.vercel_deploy_hook_ref &&
    !ENV_REFERENCE.test(contract.site.maintenance.vercel_deploy_hook_ref)
  ) {
    throw new Error("vercel_deploy_hook_ref must be env://NAME");
  }
  if (
    contract.site.repository.commit_sha !== contract.site.deployment.requested_commit_sha ||
    contract.site.repository.commit_sha !== contract.site.deployment.observed_commit_sha
  ) {
    throw new Error("publication and deployment commit identities do not match");
  }
  if (contract.site.repository.source_digest !== contract.proof.source_digest)
    throw new Error("repository and proof source digests do not match");
  if (
    contract.site.maintenance.enabled !== true ||
    contract.site.maintenance.transport !== "github-contents-api"
  ) {
    throw new Error("maintenance contract is invalid");
  }
  if (!Array.isArray(contract.site.maintenance.required_paths))
    throw new Error("maintenance.required_paths must be an array");
  const requiredPaths = new Set(contract.site.maintenance.required_paths);
  if (
    requiredPaths.size !== contract.site.maintenance.required_paths.length ||
    !DEFAULT_REQUIRED_PATHS.every((path) => requiredPaths.has(path))
  ) {
    throw new Error(
      "maintenance.required_paths must uniquely include the canonical manifest and Astro home page",
    );
  }
}

function assertHandoffProofAndIntegrity(contract: WebsiteFactoryHandoffV3): void {
  if (
    contract.proof.receipt_status !== "succeeded" ||
    contract.proof.local_build_status !== "passed" ||
    contract.proof.publication_status !== "passed" ||
    contract.proof.deployment_status !== "passed"
  ) {
    throw new Error("handoff proof is incomplete");
  }
  const { integrity, ...payload } = contract;
  if (integrity.algorithm !== "sha256" || !SHA256.test(integrity.payload_digest))
    throw new Error("handoff integrity envelope is invalid");
  if (digestHandoffPayload(payload) !== integrity.payload_digest)
    throw new Error("handoff payload digest mismatch");
}

function isStringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string" && item.length > 0);
}

function isPlainRecord(value: unknown): boolean {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function assertSiteSpecPage(page: Record<string, unknown>): void {
  if (typeof page?.path !== "string" || !page.path.startsWith("/"))
    throw new Error("discoverability_site_spec.pages[].path must start with /");
  if (typeof page.indexable !== "boolean")
    throw new Error(`discoverability_site_spec page ${page.path} needs indexable: boolean`);
  if (page.protected !== undefined && typeof page.protected !== "boolean")
    throw new Error(`discoverability_site_spec page ${page.path} protected must be boolean`);
  if (page.protected && page.indexable)
    throw new Error(
      `discoverability_site_spec page ${page.path} cannot be protected and indexable`,
    );
  if (page.access !== undefined && (typeof page.access !== "string" || !page.access))
    throw new Error(
      `discoverability_site_spec page ${page.path} access must be a non-empty string`,
    );
}

function assertSiteSpecPages(pages: unknown): void {
  if (!Array.isArray(pages) || pages.length === 0)
    throw new Error("discoverability_site_spec.pages must be a non-empty array");
  const paths = new Set<string>();
  for (const page of pages as Array<Record<string, unknown>>) {
    assertSiteSpecPage(page);
    const path = page.path as string;
    if (paths.has(path)) throw new Error(`discoverability_site_spec has a duplicate page ${path}`);
    paths.add(path);
  }
}

function assertHandoffSiteSpec(contract: WebsiteFactoryHandoffV3): void {
  const spec = contract.discoverability_site_spec;
  if (spec === undefined) return;
  if (!isPlainRecord(spec)) throw new Error("discoverability_site_spec must be an object");
  if (spec.schema !== DISCOVERABILITY_SITE_SPEC_SCHEMA)
    throw new Error(`discoverability_site_spec.schema must be ${DISCOVERABILITY_SITE_SPEC_SCHEMA}`);
  let origin: URL;
  try {
    origin = new URL(spec.origin);
  } catch {
    throw new Error("discoverability_site_spec.origin must be an absolute URL");
  }
  if (origin.protocol !== "https:" || origin.origin !== spec.origin.replace(/\/$/, ""))
    throw new Error("discoverability_site_spec.origin must be a bare https origin");
  assertSiteSpecPages(spec.pages);
  for (const key of ["organization", "website"] as const)
    if (spec[key] !== undefined && !isPlainRecord(spec[key]))
      throw new Error(`discoverability_site_spec.${key} must be an object`);
  for (const key of ["blocked_crawlers", "aliases"] as const)
    if (spec[key] !== undefined && !isStringList(spec[key]))
      throw new Error(`discoverability_site_spec.${key} must be a list of non-empty strings`);
}

function assertBareHttpsOrigin(value: unknown, field: string): void {
  let origin: string | undefined;
  try {
    const url = new URL(String(value));
    if (url.protocol === "https:") origin = url.origin;
  } catch {
    // Reported below.
  }
  if (origin === undefined || origin !== value)
    throw new Error(`${field} must be a bare https origin`);
}

function assertHandoffRelease(contract: WebsiteFactoryHandoffV3): void {
  const { release } = contract;
  if (release === undefined) return;
  if (!isPlainRecord(release)) throw new Error("release must be an object");
  if (release.target !== "production" && release.target !== "preview")
    throw new Error("release.target must be production or preview");
  if (!isUtcInstant(release.ready_at))
    throw new Error("release.ready_at must be a UTC ISO timestamp");
  if (release.content_digest_schema !== ROUTE_CONTENT_DIGEST_SCHEMA)
    throw new Error(`release.content_digest_schema must be ${ROUTE_CONTENT_DIGEST_SCHEMA}`);
  if (
    !Array.isArray(release.routes) ||
    release.routes.length === 0 ||
    release.routes.length > MAX_RELEASE_ROUTES
  )
    throw new Error(`release.routes must hold 1 to ${MAX_RELEASE_ROUTES} pages`);
  const paths = new Set<string>();
  for (const route of release.routes) {
    if (!isPlainRecord(route) || !isRoutePath(route.path))
      throw new Error("release.routes[].path must be a route path");
    if (!SHA256.test(String(route.content_digest)))
      throw new Error(`release.routes ${route.path} needs a lowercase SHA-256 content_digest`);
    if (paths.has(route.path)) throw new Error(`release.routes repeats ${route.path}`);
    paths.add(route.path);
  }
}

function assertHandoffImprovementRefs(contract: WebsiteFactoryHandoffV3): void {
  const refs = contract.improvement_refs;
  if (refs === undefined) return;
  if (!Array.isArray(refs) || refs.length === 0 || refs.length > MAX_IMPROVEMENT_REFS)
    throw new Error(`improvement_refs must hold 1 to ${MAX_IMPROVEMENT_REFS} proposals`);
  if (contract.release === undefined) throw new Error("improvement_refs needs release");
  const ids = new Set<string>();
  for (const ref of refs) {
    if (!isPlainRecord(ref) || !UUID.test(String(ref.proposal_id)))
      throw new Error("improvement_refs[].proposal_id must be a lowercase UUID");
    if (!SHA256.test(String(ref.payload_digest)))
      throw new Error("improvement_refs[].payload_digest must be lowercase SHA-256 hex");
    if (ids.has(ref.proposal_id)) throw new Error(`improvement_refs repeats ${ref.proposal_id}`);
    ids.add(ref.proposal_id);
  }
}

function assertHandoffAnalytics(contract: WebsiteFactoryHandoffV3): void {
  const { analytics } = contract;
  if (analytics === undefined) return;
  if (!isPlainRecord(analytics) || analytics.provider !== "posthog")
    throw new Error("analytics.provider must be posthog");
  if (!/^\d{1,12}$/.test(String(analytics.project_id)))
    throw new Error("analytics.project_id must be the numeric project id");
  assertBareHttpsOrigin(analytics.ingestion_host, "analytics.ingestion_host");
  // Closed on purpose: a key must have nowhere to travel.
  for (const key of Object.keys(analytics))
    if (!["provider", "project_id", "ingestion_host"].includes(key))
      throw new Error(`analytics has an unknown field ${key}`);
}

export function assertWebsiteFactoryHandoffV3(
  value: unknown,
): asserts value is WebsiteFactoryHandoffV3 {
  if (!value || typeof value !== "object") throw new Error("handoff must be an object");
  const contract = value as WebsiteFactoryHandoffV3;
  assertHandoffIdentity(contract);
  assertHandoffSeo(contract);
  assertHandoffSite(contract);
  assertHandoffSiteSpec(contract);
  assertHandoffRelease(contract);
  assertHandoffImprovementRefs(contract);
  assertHandoffAnalytics(contract);
  if (contract.geography !== undefined) assertClientGeographyV1(contract.geography);
  assertHandoffProofAndIntegrity(contract);
}
