/**
 * Describe the site target recorded in `clients.config.site_deployment` (stored
 * by the enriched-v2 registration path) for improvement-proposal records.
 *
 * SEO-Bot never mutates customer website source, repositories or deployments
 * (AGENTS §9): site builds and source edits are owned by Website-Bot. This
 * resolver therefore names the target only. It resolves no credential, reads no
 * `env://` reference, and `dryRun` is the literal `true` for every input — a
 * `schemaVersion: "2.0"` / `status: "ready"` config does not enable a write.
 */

export interface ResolvedSiteDeploymentConfig {
  websiteBotRepo: string;
  sourceBranch: string;
  /** Always true: there is no write path to enable. */
  dryRun: true;
}

interface StoredSiteDeployment {
  websiteBotRepo?: unknown;
  sourceBranch?: unknown;
}

function trimmed(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

export function siteConfigFromStoredClient(clientConfig: unknown): ResolvedSiteDeploymentConfig {
  const sd = (clientConfig as { site_deployment?: StoredSiteDeployment } | null | undefined)
    ?.site_deployment;
  return {
    websiteBotRepo: trimmed(sd?.websiteBotRepo),
    sourceBranch: trimmed(sd?.sourceBranch) || "main",
    dryRun: true,
  };
}
