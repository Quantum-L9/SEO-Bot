/* L9_META
 * layer: module
 * role: seo_bot_engine
 * status: active
 */

/**
 * ═══════════════════════════════════════════════════════════════════════════════
 * L9 SEO Bot — Site target description (write path RETIRED)
 *
 * This module used to be the transport that wrote a client's site source
 * (GitHub Contents API PUT), fired the Vercel deploy hook and dispatched
 * `build-site` to Website-Bot. That path is retired in code (AGENTS §9,
 * campaign WB-SB-CONVERGENCE-01):
 *
 *   SEO-Bot never directly mutates customer website source, repositories or
 *   deployments. Improvement proposals are records only.
 *
 * What remains names the site a proposal is ABOUT, so the record the plan
 * executor writes through execution-policy.logAction carries its target. No
 * credential is resolved and no outbound request is made from here; `dryRun`
 * is the literal `true` on every config. Site builds and source edits are
 * owned by Website-Bot.
 * ═══════════════════════════════════════════════════════════════════════════════
 */

import type { ClientConfig } from "../types/index.js";
import {
  type ResolvedSiteDeploymentConfig,
  siteConfigFromStoredClient,
} from "./site-deployment-config.js";

/** Non-secret description of a site target. `dryRun` is always `true`. */
export type SiteDeploymentConfig = ResolvedSiteDeploymentConfig;

/** Describe the single-tenant target named by the environment. Never enables a write. */
export function siteConfigFromEnv(): SiteDeploymentConfig {
  return {
    websiteBotRepo: (process.env.WEBSITE_BOT_REPO ?? "").trim(),
    sourceBranch: (process.env.SITE_SOURCE_BRANCH ?? "").trim() || "main",
    dryRun: true,
  };
}

/**
 * Describe a client's own target from its stored `clients.config`
 * (multi-tenant). Never enables a write, whatever the stored config holds —
 * raw tokens, a canonical v2 `ready` provenance block, or nothing.
 */
export function siteConfigFromClient(clientConfig?: Partial<ClientConfig>): SiteDeploymentConfig {
  return siteConfigFromStoredClient(clientConfig);
}
