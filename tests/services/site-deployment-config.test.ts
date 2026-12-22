import { afterEach, describe, expect, it, vi } from "vitest";
import { siteConfigFromStoredClient } from "../../src/services/site-deployment-config.js";

const canonical = {
  site_deployment: {
    schemaVersion: "2.0",
    status: "ready",
    githubCredentialRef: "env://TENANT_GITHUB_TOKEN",
    vercelDeployHookRef: "env://TENANT_DEPLOY_HOOK",
    websiteBotRepo: "Quantum-L9/client-site",
    sourceBranch: "main",
    verifiedCommitSha: "a".repeat(40),
    sourceDigest: "b".repeat(64),
    contractId: `client:build:${"a".repeat(40)}`,
    contractDigest: "c".repeat(64),
    verifiedAt: "2026-07-20T12:01:00.000Z",
    managedManifestPath: ".l9/generated-manifest.json",
    editableRoot: "src/pages",
    pagePathStrategy: "directory-index-astro",
  },
};

/** An environment in which the retired resolver would have gone live. */
function stubLiveEnv() {
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("SITE_DEPLOY_DRY_RUN", "false");
  vi.stubEnv("SITE_CREDENTIAL_ENV_NAMES", "TENANT_GITHUB_TOKEN,TENANT_DEPLOY_HOOK");
  vi.stubEnv("TENANT_GITHUB_TOKEN", "gh-token");
  vi.stubEnv("TENANT_DEPLOY_HOOK", "https://api.vercel.com/hook");
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("siteConfigFromStoredClient — the write path is retired", () => {
  // Inverts the retired contract: a complete, verified `schemaVersion: "2.0"`
  // config with resolvable credentials used to yield `dryRun: false`.
  it("a complete canonical v2 config with resolvable credentials still resolves dry-run", () => {
    stubLiveEnv();
    expect(siteConfigFromStoredClient(canonical)).toEqual({
      websiteBotRepo: "Quantum-L9/client-site",
      sourceBranch: "main",
      dryRun: true,
    });
  });

  it("resolves no credential: no token or deploy hook is carried on the config", () => {
    stubLiveEnv();
    const config = siteConfigFromStoredClient(canonical);
    expect(config).not.toHaveProperty("githubToken");
    expect(config).not.toHaveProperty("vercelDeployHook");
    expect(JSON.stringify(config)).not.toContain("gh-token");
    expect(JSON.stringify(config)).not.toContain("api.vercel.com");
  });

  it("does not carry a raw stored token either", () => {
    stubLiveEnv();
    const config = siteConfigFromStoredClient({
      site_deployment: {
        githubToken: "ghp_raw",
        vercelDeployHook: "https://hook/raw",
        websiteBotRepo: "Quantum-L9/tenant-a",
        sourceBranch: "release",
      },
    });
    expect(config).toEqual({
      websiteBotRepo: "Quantum-L9/tenant-a",
      sourceBranch: "release",
      dryRun: true,
    });
  });

  it("trims the target and defaults the branch", () => {
    expect(
      siteConfigFromStoredClient({
        site_deployment: { websiteBotRepo: "  o/r  ", sourceBranch: " " },
      }),
    ).toEqual({ websiteBotRepo: "o/r", sourceBranch: "main", dryRun: true });
  });

  it.each<[string, unknown]>([
    ["undefined", undefined],
    ["null", null],
    ["no site_deployment block", {}],
    ["non-string fields", { site_deployment: { websiteBotRepo: 42, sourceBranch: {} } }],
  ])("tolerates %s and stays dry-run", (_label, clientConfig) => {
    expect(siteConfigFromStoredClient(clientConfig)).toEqual({
      websiteBotRepo: "",
      sourceBranch: "main",
      dryRun: true,
    });
  });

  // Every provenance variant the retired resolver distinguished: none of them,
  // valid or corrupt, may produce anything but dry-run.
  it.each<[string, Record<string, unknown>]>([
    ["valid contract", {}],
    ["status not ready", { status: "inactive" }],
    ["schemaVersion not 2.0", { schemaVersion: "1.0" }],
    ["verifiedCommitSha missing", { verifiedCommitSha: undefined }],
    ["sourceDigest malformed", { sourceDigest: "nothex" }],
    ["contractId blank", { contractId: "" }],
    ["contractDigest missing", { contractDigest: undefined }],
    ["verifiedAt unparseable", { verifiedAt: "not-a-date" }],
    ["managedManifestPath wrong", { managedManifestPath: ".l9/other.json" }],
    ["editableRoot wrong", { editableRoot: "pages" }],
    ["pagePathStrategy wrong", { pagePathStrategy: "flat" }],
    ["websiteBotRepo blank", { websiteBotRepo: "   " }],
  ])("stays dry-run when %s", (_label, override) => {
    stubLiveEnv();
    const config = siteConfigFromStoredClient({
      site_deployment: { ...canonical.site_deployment, ...override },
    });
    expect(config.dryRun).toBe(true);
  });
});
