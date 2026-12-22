import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { claimsGate, GATE_BY_ID, sourceGate } from "../../scripts/validation/gate-registry.js";

const tenantRows = vi.hoisted(() => ({ rows: [] as Record<string, unknown>[] }));
vi.mock("pg", () => ({
  default: {
    Pool: class {
      query = async () => ({ rows: tenantRows.rows });
      end = async () => {};
    },
  },
}));

const directories: string[] = [];
afterEach(async () =>
  Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  ),
);

async function repository(): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "seo-gate-"));
  directories.push(root);
  await mkdir(path.join(root, "src"), { recursive: true });
  await mkdir(path.join(root, "scripts"), { recursive: true });
  await writeFile(path.join(root, "src", "index.ts"), "export {};\n");
  await writeFile(
    path.join(root, "package.json"),
    JSON.stringify({ scripts: { test: "vitest run" } }),
  );
  await writeFile(path.join(root, "README.md"), "# Repository\n");
  return root;
}

describe("claimsGate", () => {
  it("scans root Markdown files outside the historical hard-coded list", async () => {
    const root = await repository();
    await writeFile(
      path.join(root, "SECURITY.md"),
      "Run `npm run imaginary` and the repository is production-ready.\n",
    );
    const result = await claimsGate({ root, profile: "ci" });
    expect(result.status).toBe("FAIL");
    expect(result.assertions?.find((item) => item.id === "claims.commands")?.actual).toEqual(
      expect.arrayContaining([expect.stringContaining("SECURITY.md: npm run imaginary")]),
    );
    expect(result.assertions?.find((item) => item.id === "claims.readiness")?.result).toBe("FAIL");
  });
});

describe("sourceGate", () => {
  it("reports unfinished markers, missing script targets, package-manager drift, and static evidence", async () => {
    const root = await repository();
    await writeFile(path.join(root, "scripts", "worker.ts"), "// HACK\n");
    await writeFile(
      path.join(root, "package.json"),
      JSON.stringify({ scripts: { worker: "tsx scripts/missing.ts" } }),
    );
    await writeFile(path.join(root, "README.md"), "Use pnpm.\n");
    await mkdir(path.join(root, "validation"), { recursive: true });
    await writeFile(path.join(root, "validation", "source_checks.jsonl"), '{"status":"PASS"}\n');
    const result = await sourceGate({ root, profile: "ci" });
    expect(result.status).toBe("FAIL");
    const byId = new Map(result.assertions?.map((item) => [item.id, item.result]));
    expect(byId.get("source.forbidden-markers")).toBe("FAIL");
    expect(byId.get("source.script-targets")).toBe("FAIL");
    expect(byId.get("source.package-manager-refs")).toBe("FAIL");
    expect(byId.get("source.static-evidence")).toBe("FAIL");
  });
});

describe("tenant-readiness gate", () => {
  afterEach(() => vi.unstubAllEnvs());

  async function deployConfig(siteDeployment: Record<string, unknown> | undefined) {
    vi.stubEnv("DATABASE_URL", "postgres://reader@localhost/seo");
    tenantRows.rows = [
      { id: "c1", domain: "acme.com", config: { site_deployment: siteDeployment } },
    ];
    const gate = GATE_BY_ID.get("tenant-readiness");
    const result = await gate?.execute({ root: process.cwd(), profile: "production" });
    return result?.assertions?.find((item) => item.id === "tenant.deploy-config");
  }

  it.each([
    ["a repo-only target", { websiteBotRepo: "Quantum-L9/acme-site" }],
    [
      "what add-client stores when the repo is skipped",
      { websiteBotRepo: "", sourceBranch: "main" },
    ],
    ["no site_deployment block", undefined],
  ])("accepts %s", async (_label, siteDeployment) => {
    expect((await deployConfig(siteDeployment))?.result).toBe("PASS");
  });

  it("still reports a stored token that names no repository", async () => {
    const assertion = await deployConfig({ githubToken: "ghp_x", websiteBotRepo: " " });
    expect(assertion?.result).toBe("FAIL");
    expect(assertion?.actual).toEqual(["acme.com"]);
  });
});
