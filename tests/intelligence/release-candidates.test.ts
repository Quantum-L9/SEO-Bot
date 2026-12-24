/* L9_META
 * layer: test
 * role: intelligence_unit_test
 * status: active
 */

/**
 * One row, one sealed proposal. Registration rebuilds the digest a listing gave
 * out, so whatever may change on a row after its approval must stay outside it.
 */

import { assertImprovementProposalV1, isRoutePath } from "@quantum-l9/bot-interop";
import { describe, expect, it } from "vitest";
import {
  buildImprovementProposal,
  type ProposalRow,
  routePathOf,
  unsealableReason,
} from "../../src/intelligence/release-candidates.js";

const row = (
  overrides: Partial<ProposalRow> = {},
  metadata: Record<string, unknown> = {},
): ProposalRow => ({
  id: "00000000-0000-4000-8000-000000000001",
  domain: "acme.example",
  formerAddresses: null,
  action: "meta_title_update",
  module: "serp-intelligence",
  description: "Update the title",
  rationale: "Rank higher",
  options: null,
  selectedOption: null,
  approvedBy: "operator-dashboard",
  approvedAt: new Date("2026-12-11T09:00:00.000Z"),
  createdAt: new Date("2026-12-10T09:00:00.000Z"),
  metadata: {
    proposalOnly: true,
    keyword: "roof repair",
    clientUrl: "https://acme.example/roofing/?utm=x",
    ...metadata,
  },
  ...overrides,
});
const digestOf = (value: ProposalRow) =>
  buildImprovementProposal(value, "acme").integrity.payload_digest;

describe("routePathOf", () => {
  it.each([
    ["https://acme.example", "/"],
    ["https://acme.example/", "/"],
    ["https://acme.example/services/?a=1#top", "/services"],
    ["/services//", "/services"],
    ["services/roofing", "/services/roofing"],
    ["https://acme.example/caf%C3%A9", "/caf%C3%A9"],
  ])("%s is %s", (page, path) => {
    expect(routePathOf(page)).toBe(path);
    expect(isRoutePath(path)).toBe(true);
  });

  it.each(["/a page", "/a//b", "/a\\b"])("refuses %s", (page) => {
    expect(() => routePathOf(page)).toThrow("not a page path");
  });
});

describe("buildImprovementProposal", () => {
  it("keeps its digest while the row is worked on after the approval", () => {
    const later = row(
      {},
      {
        follow_up: { status: "queued" },
        measurement_deferred_at: "2026-12-12T00:00:00.000Z",
        release_withdrawals: [{ contractId: "r1" }],
      },
    );
    expect(digestOf(later)).toBe(digestOf(row()));
  });

  it.each([
    ["its text", row({ description: "Another title" })],
    ["its value", row({}, { proposedValue: "x" })],
    ["its page", row({}, { clientUrl: "/other" })],
    ["its approval", row({ approvedAt: new Date("2026-12-11T09:00:00.001Z") })],
  ])("changes its digest with %s", (_what, changed) => {
    expect(digestOf(changed)).not.toBe(digestOf(row()));
  });

  it("names the site as a bare host, and binds it", () => {
    const proposal = buildImprovementProposal(row({ domain: "https://WWW.Acme.example/" }), "acme");
    expect(proposal.site).toBe("acme.example");
    expect(proposal.integrity.payload_digest).toBe(digestOf(row()));
    const byPath = { clientUrl: "/roofing" };
    expect(digestOf(row({ domain: "acme-roofs.example" }, byPath))).not.toBe(
      digestOf(row({}, byPath)),
    );
    expect(unsealableReason(row({ domain: "localhost" }), "acme")).toBe(
      "its client's domain is not a host name",
    );
  });

  it("refuses a page of another host, because only its path would travel", () => {
    const at = (clientUrl: string) => unsealableReason(row({}, { clientUrl }), "acme");
    expect(at("https://rival.example/roofing")).toBe("its page is on another host than the site");
    expect(at("https://blog.acme.example/roofing")).toBe(
      "its page is on another host than the site",
    );
    for (const own of ["https://www.acme.example/roofing", "HTTPS://ACME.example/roofing", "/r"]) {
      expect(at(own)).toBeNull();
    }
  });

  it("accepts a page of the site's own former address, by its path", () => {
    const formerAddresses = [{ host: "acme.vercel.app", movedAt: "x", contractId: "c" }];
    const at = (clientUrl: string) => row({ formerAddresses }, { clientUrl });
    const page = at("https://acme.vercel.app/roofing/");
    expect(buildImprovementProposal(page, "acme")).toMatchObject({
      site: "acme.example",
      target: { page: "/roofing" },
    });
    expect(digestOf(page)).toBe(digestOf(at("https://acme.example/roofing")));
    for (const foreign of ["https://rival.vercel.app/roofing", "https:///roofing"]) {
      expect(unsealableReason(at(foreign), "acme")).toBe(
        "its page is on another host than the site",
      );
    }
  });

  it("binds the client", () => {
    expect(buildImprovementProposal(row(), "other").integrity.payload_digest).not.toBe(
      digestOf(row()),
    );
  });

  it("cuts long text on a whole character and says which field it cut", () => {
    const proposal = buildImprovementProposal(
      row({ description: `${"a".repeat(1_999)}😀` }, { proposedValue: "v".repeat(5_000) }),
      "acme",
    );
    assertImprovementProposalV1(proposal);
    expect(proposal.untrusted_text.description).toBe("a".repeat(1_999));
    expect(proposal.untrusted_text.proposed_value).toHaveLength(4_000);
    expect(proposal.untrusted_text.truncated).toEqual(["description", "proposed_value"]);
  });

  it("says what the chosen option was, not only its letter", () => {
    const options = [
      { id: "a", label: "Keep", description: "Do nothing" },
      { id: "b", label: "Rewrite", description: "Name the city" },
    ];
    const { untrusted_text } = buildImprovementProposal(
      row({ options, selectedOption: "b" }),
      "acme",
    );
    expect(untrusted_text.selected_option).toBe("b: Rewrite: Name the city");
  });

  it("names the evidence a row has, and works for a row that has none", () => {
    expect(buildImprovementProposal(row(), "acme").evidence_refs).toEqual([]);
    const refs = buildImprovementProposal(
      row(
        {},
        {
          gapAnalysisId: "gap-1",
          gapAnalysedAt: "2026-12-09T09:00:00.000Z",
          opportunity_fingerprint: "fp",
        },
      ),
      "acme",
    ).evidence_refs;
    expect(refs).toEqual([
      { kind: "gap_analysis", id: "gap-1", observed_at: "2026-12-09T09:00:00.000Z" },
      { kind: "intelligence_opportunity", id: "fp", observed_at: "2026-12-10T09:00:00.000Z" },
    ]);
  });

  it("names the citation checks behind an FAQ proposal, and skips what is not one", () => {
    const observedAt = "2026-12-09T09:00:00.000Z";
    const refsOf = (observations: unknown) => {
      const proposal = buildImprovementProposal(row({}, { observations }), "acme");
      assertImprovementProposalV1(proposal);
      return proposal.evidence_refs;
    };
    expect(refsOf([{ id: "check-1", query: "q?", observedAt }, null, { id: 7 }, "x"])).toEqual([
      { kind: "answer_engine_observation", id: "check-1", observed_at: observedAt },
    ]);
    expect(refsOf("not a list")).toEqual([]);
    expect(
      refsOf(Array.from({ length: 40 }, (_, n) => ({ id: `c-${n}`, observedAt }))),
    ).toHaveLength(18);
  });

  it("says why a row cannot be sent", () => {
    expect(unsealableReason(row(), "acme")).toBeNull();
    expect(unsealableReason(row({}, { clientUrl: "/a b" }), "acme")).toBe(
      "its page is not a page path",
    );
    expect(unsealableReason(row({ approvedAt: null }), "acme")).toContain("approval");
  });
});
