import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Any outbound call from the site-deployment module would land on one of these.
const { axiosSpies, axiosRequest } = vi.hoisted(() => {
  const axiosRequest = vi.fn();
  return {
    axiosRequest,
    axiosSpies: {
      get: vi.fn(),
      post: vi.fn(),
      put: vi.fn(),
      patch: vi.fn(),
      delete: vi.fn(),
      request: axiosRequest,
    },
  };
});
vi.mock("axios", () => ({ default: Object.assign(axiosRequest, axiosSpies) }));

vi.mock("../../src/core/logger.js", () => ({
  createModuleLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

import * as siteDeployment from "../../src/services/site-deployment.js";
import { siteConfigFromClient, siteConfigFromEnv } from "../../src/services/site-deployment.js";
import type { ClientConfig } from "../../src/types/index.js";

const ROOT = resolve(__dirname, "../..");

/** A partial ClientConfig carrying only a site_deployment block — mirrors the
 *  JSONB reality where existing clients may omit it. */
function clientWithDeployment(sd?: ClientConfig["site_deployment"]): Partial<ClientConfig> {
  return sd ? { site_deployment: sd } : {};
}

const fetchSpy = vi.fn().mockRejectedValue(new Error("no network in site-deployment"));

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("fetch", fetchSpy);
  // Neutralize the env kill switches the retired path honored, and supply the
  // credentials it needed: only the code itself may keep this dry-run.
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("SITE_DEPLOY_DRY_RUN", "false");
  vi.stubEnv("GITHUB_TOKEN", "ghp_env");
  vi.stubEnv("VERCEL_DEPLOY_HOOK", "https://hook.vercel/env");
  vi.stubEnv("WEBSITE_BOT_REPO", "Quantum-L9/Website-Bot");
  vi.stubEnv("SITE_SOURCE_BRANCH", "release");
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function expectNoOutboundRequest() {
  expect(fetchSpy).not.toHaveBeenCalled();
  for (const [method, spy] of Object.entries(axiosSpies)) {
    expect(spy, `axios.${method}`).not.toHaveBeenCalled();
  }
}

describe("site-deployment — the write surface is gone", () => {
  it("exports only the two target-description builders", () => {
    // The retired exports — updateMetaTitle, updateMetaDescription, injectSchema,
    // updateHeading, rewritePageContent, updateFaq, triggerVercelDeploy,
    // requestSiteBuild, getSiteDeploymentService — must not come back unnoticed.
    expect(Object.keys(siteDeployment).sort()).toEqual([
      "siteConfigFromClient",
      "siteConfigFromEnv",
    ]);
  });
});

describe("siteConfigFromEnv — always dry-run", () => {
  it("names the env target and stays dry-run with a full write environment", () => {
    expect(siteConfigFromEnv()).toEqual({
      websiteBotRepo: "Quantum-L9/Website-Bot",
      sourceBranch: "release",
      dryRun: true,
    });
    expectNoOutboundRequest();
  });

  it("defaults the branch and tolerates an unset target", () => {
    vi.stubEnv("WEBSITE_BOT_REPO", "");
    vi.stubEnv("SITE_SOURCE_BRANCH", "");
    expect(siteConfigFromEnv()).toEqual({ websiteBotRepo: "", sourceBranch: "main", dryRun: true });
  });
});

describe("siteConfigFromClient — always dry-run (MT)", () => {
  // Inverts the retired G6 control: a fully-populated site_deployment used to
  // yield dryRun:false and carry the token.
  it("a fully-populated raw-token site_deployment resolves dry-run and carries no credential", () => {
    const cfg = siteConfigFromClient(
      clientWithDeployment({
        githubToken: "ghp_live",
        websiteBotRepo: "Quantum-L9/tenant-a",
        vercelDeployHook: "https://hook/a",
        sourceBranch: "release",
      }),
    );
    expect(cfg).toEqual({
      websiteBotRepo: "Quantum-L9/tenant-a",
      sourceBranch: "release",
      dryRun: true,
    });
    expectNoOutboundRequest();
  });

  it('a canonical schemaVersion "2.0" ready config does NOT enable writes', () => {
    const cfg = siteConfigFromClient({
      site_deployment: {
        schemaVersion: "2.0",
        status: "ready",
        githubCredentialRef: "env://GITHUB_TOKEN",
        vercelDeployHookRef: "env://VERCEL_DEPLOY_HOOK",
        websiteBotRepo: "Quantum-L9/tenant-v2",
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
    } as unknown as Partial<ClientConfig>);
    expect(cfg).toEqual({
      websiteBotRepo: "Quantum-L9/tenant-v2",
      sourceBranch: "main",
      dryRun: true,
    });
    expect(JSON.stringify(cfg)).not.toContain("ghp_env");
  });

  it("a missing token, a blank repo and an absent block all stay dry-run", () => {
    expect(
      siteConfigFromClient(clientWithDeployment({ websiteBotRepo: "Quantum-L9/tenant-a" })).dryRun,
    ).toBe(true);
    expect(
      siteConfigFromClient(clientWithDeployment({ githubToken: "ghp_live", websiteBotRepo: "" }))
        .dryRun,
    ).toBe(true);
    const absent = siteConfigFromClient(clientWithDeployment());
    expect(absent.dryRun).toBe(true);
    expect(absent.sourceBranch).toBe("main");
    expect(siteConfigFromClient().dryRun).toBe(true);
  });
});

// ── Source-level invariant ─────────────────────────────────────────────────────
// SEO-Bot never mutates customer website source, repositories or deployments.
// No source path may issue PUT/POST/PATCH/DELETE to
// api.github.com/repos/*/contents, dispatch a repository build, or fire a
// deploy hook. Reads (GET) of the contents API stay legal.
describe("source invariant — no SEO-Bot path writes customer site source", () => {
  function* walk(dir: string): Generator<string> {
    for (const entry of readdirSync(dir)) {
      if (entry === "node_modules" || entry === "dist") continue;
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) yield* walk(full);
      else if (/\.[cm]?tsx?$/.test(entry)) yield full;
    }
  }

  function stripComments(source: string): string {
    return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/[^\n]*/g, "$1");
  }

  const files = ["src", "scripts"].flatMap((dir) =>
    [...walk(join(ROOT, dir))].map((file) => ({
      name: relative(ROOT, file),
      code: stripComments(readFileSync(file, "utf8")),
    })),
  );

  const GITHUB_REPO_API = /api\.github\.com\/repos\//;
  // A contents endpoint, written literally or as a template (`/contents/${path}`).
  const CONTENTS_ENDPOINT = /\/contents(?:\/|\b)/;
  const NON_GET_CALL = /\.\s*(?:put|post|patch|delete)\s*\(/i;
  const NON_GET_METHOD = /method\s*:\s*["'`](?:PUT|POST|PATCH|DELETE)["'`]/i;

  it("walks a real tree (guards against a vacuous pass)", () => {
    expect(files.length).toBeGreaterThan(50);
    expect(files.some((f) => f.name === join("src", "services", "site-deployment.ts"))).toBe(true);
    expect(files.some((f) => f.name === join("src", "services", "plan-executor.ts"))).toBe(true);
  });

  it("the detector fires on the retired write shapes", () => {
    const retiredPut =
      "const url = base + '/repos/' + repo + '/contents/' + filePath; await axios.put(url, body);";
    const retiredFetch =
      'await fetch("https://api.github.com/repos/o/r/contents/a.md", { method: "PUT" });';
    expect(CONTENTS_ENDPOINT.test(retiredPut) && NON_GET_CALL.test(retiredPut)).toBe(true);
    expect(CONTENTS_ENDPOINT.test(retiredFetch) && NON_GET_METHOD.test(retiredFetch)).toBe(true);
  });

  it("no file that addresses a GitHub contents endpoint issues a non-GET request", () => {
    const offenders = files
      .filter(
        (f) =>
          CONTENTS_ENDPOINT.test(f.code) &&
          (GITHUB_REPO_API.test(f.code) || /\/repos\//.test(f.code)) &&
          (NON_GET_CALL.test(f.code) || NON_GET_METHOD.test(f.code)),
      )
      .map((f) => f.name);
    expect(
      offenders,
      "SEO-Bot must not write to api.github.com/repos/*/contents (AGENTS §9). " +
        "Record a proposal through execution-policy instead.",
    ).toEqual([]);
  });

  it("no file dispatches a repository build or fires a deploy hook", () => {
    const offenders: string[] = [];
    for (const f of files) {
      if (/\/repos\/[^"'`\s]*\/dispatches/.test(f.code)) offenders.push(`${f.name} → /dispatches`);
      if (/event_type\s*:\s*["'`]build-site["'`]/.test(f.code))
        offenders.push(`${f.name} → build-site`);
      if (/\.\s*(?:put|post|patch|delete)\s*\([^)]*[dD]eployHook/.test(f.code))
        offenders.push(`${f.name} → deploy hook request`);
    }
    expect(offenders).toEqual([]);
  });

  it("the site-deployment modules and the plan executor import no HTTP client", () => {
    for (const name of [
      "src/services/site-deployment.ts",
      "src/services/site-deployment-config.ts",
      "src/services/plan-executor.ts",
      "scripts/request-site-build.ts",
    ]) {
      const code = stripComments(readFileSync(join(ROOT, name), "utf8"));
      expect(code, name).not.toMatch(/from\s+["'](?:axios|node:https?|undici)["']/);
      expect(code, name).not.toMatch(/\bfetch\s*\(/);
    }
  });
});
