/* L9_META
 * layer: test
 * role: service_unit_test
 * status: active
 */

/**
 * LIVE-F-13: SEO-Bot gate false positives found by the Website-Bot audit
 * (Quantum-L9/Website-Bot#387, AUD2-S7). Each case is built from the input the
 * finding states, against the recorded QAP contract and facts. No gate rule is
 * relaxed: each fix makes the writer's instructions, or a matcher, agree with
 * the gate it serves.
 */

import { readFileSync } from "node:fs";
import type { PageContentContractRoute, VerifiedBusinessFact } from "@quantum-l9/bot-interop";
import { describe, expect, it, vi } from "vitest";
import { factNumbers } from "../../src/build-intelligence/claim-grounding.js";
import { ungroundedMechanicsTerms } from "../../src/build-intelligence/content-duplication.js";
import { mechanicsTermsToAvoid } from "../../src/build-intelligence/structured-content.js";

vi.mock("../../src/core/logger.js", () => ({
  createModuleLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

interface QapReplayRequirements {
  business_facts: VerifiedBusinessFact[];
}

const QAP: QapReplayRequirements = JSON.parse(
  readFileSync(new URL("./fixtures/qap-replay-requirements.json", import.meta.url), "utf8"),
);

/** A contract route carrying only what these rules read: the verified facts. */
function routeWithFacts(): PageContentContractRoute {
  return { business_facts: QAP.business_facts } as unknown as PageContentContractRoute;
}

describe('AUD2-S7b: the writer is told every build-mechanics word the gate rejects, "https" included', () => {
  it("the QAP facts carry the site URL, which contains https, but no fact uses https as a word", () => {
    const url = QAP.business_facts.find((fact) => fact.fact_id === "fact-site-url")?.value;
    expect(url).toBe("https://www.quantumaipartners.com");
    expect(ungroundedMechanicsTerms(routeWithFacts())).toContain("https");
  });

  it("the never-write list is the gate's own list", () => {
    const route = routeWithFacts();
    expect(mechanicsTermsToAvoid(route)).toEqual(ungroundedMechanicsTerms(route));
    expect(mechanicsTermsToAvoid(route)).toContain("https");
  });
});

describe("AUD2-S8: a number in a fact key grounds nothing", () => {
  it("stage_4_close_deals does not ground 4; a number in a value still does", () => {
    const facts = [
      { fact_id: "fact-stage_4_close_deals", key: "stage_4_close_deals", value: "Close Deals." },
      { fact_id: "fact-years", key: "years_in_business", value: "Founded 12 years ago." },
    ] as unknown as VerifiedBusinessFact[];
    expect([...factNumbers(facts)]).toEqual(["12"]);
  });

  it("the QAP stage keys (stage_1 .. stage_4) ground nothing; only the value's 3D does", () => {
    expect([...factNumbers(QAP.business_facts)]).toEqual(["3"]);
  });
});
