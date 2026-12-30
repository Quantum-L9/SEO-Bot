/* L9_META
 * layer: test
 * role: deployment_contract_test
 * status: active
 */

/**
 * Holds `.l9/deployment.yaml` to the operator's decisions of 2026-12-24 (ADR-0027). The limits are
 * locked: a change to one must change this test in the same pull request.
 */

import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import { describe, expect, it } from "vitest";
import { defaultSpendLedgerDir } from "../../src/build-intelligence/spend-ledger.js";
import {
  BUNDLED_CONTRACT,
  BUNDLED_CONTRACT_SOURCE,
} from "../../src/modules/web-vitals/discoverability-contract.js";

const contract = readFileSync(new URL("../../.l9/deployment.yaml", import.meta.url), "utf8");

/** The value of a name under `runtime.environment`. */
function setting(name: string): string | undefined {
  return contract.match(new RegExp(`^ {4}${name}: "?([^"\\n]*)"?$`, "m"))?.[1];
}

describe("production deployment contract", () => {
  it("keeps the locked spending limits", () => {
    expect(setting("DAILY_SPEND_CAP")).toBe("1");
    expect(setting("DEFAULT_CLIENT_MONTHLY_BUDGET")).toBe("20");
  });

  it("starts with every action that changes a site or contacts anyone switched off", () => {
    expect(setting("INTELLIGENCE_MODE")).toBe("observe");
    expect(setting("INTELLIGENCE_ALLOW_OUTREACH_ROUTING")).toBe("false");
    expect(setting("INTELLIGENCE_ALLOW_SITE_MUTATION")).toBe("false");
    expect(setting("SITE_DEPLOY_DRY_RUN")).toBe("true");
    expect(setting("SERP_MAPS_KEYWORDS_PER_RUN")).toBe("0");
  });

  it("has a port of its own on C2, and is recognised by the version it answers", () => {
    const port = Number(contract.match(/^ {6}host_port: (\d+)$/m)?.[1]);
    expect(port).toBeGreaterThan(1023);
    expect([8210, 8211, 8787, 18080, 18090, 18100]).not.toContain(port);
    expect(contract).toMatch(/^ {2}post_deploy:\n(?: {4}.*\n)* {4}version_field: version$/m);
  });

  it("reads the check contract from the image, which its build puts beside the code", () => {
    expect(setting("DISCOVERABILITY_CONTRACT_SOURCE")).toBe(BUNDLED_CONTRACT_SOURCE);
    const root = new URL("../../", import.meta.url);
    const file = BUNDLED_CONTRACT.file.href.slice(root.href.length);
    const { scripts } = JSON.parse(readFileSync(new URL("package.json", root), "utf8")) as {
      scripts: { build: string };
    };
    expect(scripts.build).toBe(`tsc && cp ${file} ${dirname(file).replace("src", "dist")}/`);
  });

  it("asks no other repository for a file at run time", () => {
    expect(contract).not.toMatch(/raw\.githubusercontent\.com/);
  });

  it("keeps the spend ledger across releases, on the path the code writes to", () => {
    const inImage = defaultSpendLedgerDir().replace(process.cwd(), "/app");
    expect(contract).toContain(`mount_path: ${inImage}\n`);
  });
});
