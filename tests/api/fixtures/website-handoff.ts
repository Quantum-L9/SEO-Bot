/* L9_META
 * layer: test
 * role: api_test_fixture
 * status: active
 */

/**
 * A sealed Website-Bot handoff (l9.website-factory.handoff 3.0) and the GitHub
 * double its maintenance-readiness probes read, shared by the registration
 * tests. Each test names only what it varies.
 */

import {
  digestHandoffPayload,
  sealWebsiteFactoryHandoff,
  type WebsiteFactoryHandoffV3,
} from "@quantum-l9/bot-interop";

export const HANDOFF_COMMIT = "a".repeat(40);
/** The credential reference Website-Bot's handoff emitter uses unless configured otherwise. */
export const WEBSITE_BOT_DEFAULT_CREDENTIAL_REF = "env://SEO_BOT_SITE_GITHUB_TOKEN";
const SOURCE_DIGEST = "b".repeat(64);

export interface HandoffOptions {
  clientId: string;
  domain: string;
  name: string;
  industry: string;
  state: string;
  keyword: string;
  repo: string;
  deploymentUrl: string;
  emittedAt?: string;
  /** The release commit; defaults to HANDOFF_COMMIT. */
  commit?: string;
  /** Defaults to a per-client name; Website-Bot's own default is WEBSITE_BOT_DEFAULT_CREDENTIAL_REF. */
  githubCredentialRef?: string;
  /** Extra top-level fields, sealed with the rest (e.g. discoverability_site_spec). */
  extra?: Record<string, unknown>;
  /**
   * Seal without bot-interop's sender-side validation, as a sender that skipped
   * it would: the digest is correct, the content is whatever was given.
   */
  unvalidated?: boolean;
}

export function sealedHandoff(options: HandoffOptions) {
  const commit = options.commit ?? HANDOFF_COMMIT;
  const payload = {
    protocol: "l9.website-factory.handoff",
    schema_version: "3.0",
    contract_id: `${options.clientId}:build:${commit}`,
    emitted_at: options.emittedAt ?? "2026-07-20T12:00:00.000Z",
    client: {
      id: options.clientId,
      domain: options.domain,
      name: options.name,
      industry: options.industry,
      state: options.state,
    },
    seo: { target_keywords: [{ keyword: options.keyword, priority: "high" }], competitor_urls: [] },
    site: {
      repository: {
        provider: "github",
        full_name: options.repo,
        repository_id: "123",
        branch: "main",
        commit_sha: commit,
        source_digest: SOURCE_DIGEST,
        managed_manifest_path: ".l9/generated-manifest.json",
        editable_root: "src/pages",
        page_path_strategy: "directory-index-astro",
      },
      deployment: {
        provider: "vercel",
        project_id: "prj_1",
        deployment_id: "dpl_1",
        deployment_url: options.deploymentUrl,
        state: "READY",
        requested_commit_sha: commit,
        observed_commit_sha: commit,
      },
      maintenance: {
        enabled: true,
        transport: "github-contents-api",
        github_credential_ref: options.githubCredentialRef ?? "env://CLIENT_GITHUB_TOKEN",
        required_paths: [".l9/generated-manifest.json", "src/pages/index.astro"],
      },
    },
    proof: {
      receipt_id: "rcpt_1",
      receipt_status: "succeeded",
      source_digest: SOURCE_DIGEST,
      dist_digest: "c".repeat(64),
      local_build_status: "passed",
      publication_status: "passed",
      deployment_status: "passed",
    },
    ...options.extra,
  };
  const typed = payload as Parameters<typeof sealWebsiteFactoryHandoff>[0];
  if (!options.unvalidated) return sealWebsiteFactoryHandoff(typed);
  const unchecked: WebsiteFactoryHandoffV3 = {
    ...typed,
    integrity: { algorithm: "sha256", payload_digest: digestHandoffPayload(typed) },
  };
  return unchecked;
}

/**
 * GitHub answers for the handoff's repository: present, on the handoff's commit
 * unless `head` says the branch has moved on.
 */
export function githubFetch(
  repo: string,
  options: { repoStatus?: number; head?: string } = {},
): typeof fetch {
  return async (input) => {
    const url = input instanceof Request ? input.url : input.toString();
    if (url.endsWith(`/repos/${repo}`)) {
      return Response.json({ id: 123, full_name: repo }, { status: options.repoStatus ?? 200 });
    }
    if (url.includes("/git/ref/heads/main")) {
      return Response.json({ object: { sha: options.head ?? HANDOFF_COMMIT } });
    }
    if (url.includes("/contents/")) return Response.json({ sha: "file-sha" });
    return Response.json({}, { status: 500 });
  };
}
