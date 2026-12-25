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
import { describe, expect, it } from "vitest";
import { defaultSpendLedgerDir } from "../../src/build-intelligence/spend-ledger.js";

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

  it("keeps the spend ledger across releases, on the path the code writes to", () => {
    const inImage = defaultSpendLedgerDir().replace(process.cwd(), "/app");
    expect(contract).toContain(`mount_path: ${inImage}\n`);
  });
});
