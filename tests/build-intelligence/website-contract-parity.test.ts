/* L9_META
 * layer: test
 * role: cross_repository_content_rule_parity
 * status: active
 */

/**
 * The fixture is the exact PageContentContract payload Website-Bot's real
 * compiler produced for its redesign fixture, plus the home route of the
 * accepted StructuredContentPackage and the findings Website-Bot's real
 * Chromium checker returned for the built page. SEO-Bot's production
 * projection consumes that contract directly: no hand-written quality rules.
 *
 * The two bots agree on every content finding. The only difference is the
 * rendered word count: 86 at the renderer, 83 in the producer, because the
 * Astro layout adds chrome the producer never authored. That is a recorded
 * presentation difference, not a parity defect.
 */

import { readFileSync } from "node:fs";
import {
  type PageContentContractV1,
  type StructuredContentRoute,
  sealIntelligenceArtifact,
} from "@quantum-l9/bot-interop";
import { describe, expect, it } from "vitest";
import {
  renderedContentReport,
  renderedRuleInputsFor,
} from "../../src/build-intelligence/rendered-content-findings.js";

interface Fixture {
  contract: PageContentContractV1;
  home: StructuredContentRoute;
  websiteFindings: Array<{ check: string; detail: string }>;
}

const fixture = JSON.parse(
  readFileSync(
    new URL("../fixtures/website-parity/content-rule-parity.json", import.meta.url),
    "utf8",
  ),
) as Fixture;

const contract = sealIntelligenceArtifact({
  artifact_type: "page_content_contract",
  client_id: "cross-repo-parity",
  build_id: "cross-repo-parity",
  producer: { repo: "Website-Bot", version: "fixture-parity" },
  produced_at: "2026-12-02T00:00:00.000Z",
  payload: fixture.contract,
});

const inputs = renderedRuleInputsFor(contract.payload, "/");
const contractRoute = fixture.contract.routes.find((route) => route.route_id === "/");
if (!contractRoute) throw new Error("fixture home contract route missing");
const report = renderedContentReport(fixture.home, contractRoute, inputs);
const codes = report.findings.map((finding) => finding.split(":")[0]);

describe("Website-Bot contract consumed by the SEO-Bot production projection", () => {
  it("carries the resolved navigation labels and operator primary CTA", () => {
    expect(inputs.navLabels).toEqual(["Contact"]);
    expect(inputs.primaryCta).toEqual({
      label: "Request a quote",
      action_keys: ["request_a_quote", "request_quote"],
    });
  });

  it("carries the renderer's eyebrow presentation for the authored story eyebrow", () => {
    expect(inputs.sections?.story).toEqual({
      with_heading: "label",
      without_heading: "heading",
    });
  });

  it("agrees with the rendered checker: only the word floor fails", () => {
    expect(codes).toEqual(["WORD_FLOOR"]);
    expect(fixture.websiteFindings.map((finding) => finding.check)).toEqual(["word-count-floor"]);
  });

  it("does not judge the eyebrow, navigation labels, or operator CTA as copy defects", () => {
    expect(codes).not.toContain("RUN_ON_TEXT");
    expect(codes).not.toContain("CONTROLS_AS_COPY");
  });

  it("records the renderer's extra template chrome as the only word-count difference", () => {
    expect(report.findings[0]).toContain("83 rendered words");
    expect(fixture.websiteFindings[0]?.detail).toContain("86 words");
  });
});
