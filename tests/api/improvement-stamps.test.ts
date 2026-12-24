/* L9_META
 * layer: test
 * role: api_unit_test
 * status: active
 */

/**
 * The decisions behind a release stamp, without a database. The statements that
 * apply them run on real Postgres in tests/live/improvement-loop.live.test.ts.
 */

import { readFileSync } from "node:fs";
import {
  assertImprovementResults,
  assertWebsiteFactoryHandoffV3,
  IMPROVEMENT_OUTCOMES,
  type WebsiteFactoryHandoffV3,
} from "@quantum-l9/bot-interop";
import { describe, expect, it } from "vitest";
import {
  judgeImprovement,
  type NamedProposalRow,
  type PageComparison,
  productionRelease,
  readLastProductionRelease,
} from "../../src/api/clients/improvement-stamps.js";
import { buildImprovementProposal } from "../../src/intelligence/release-candidates.js";

// The bytes both repositories test against.
const golden: WebsiteFactoryHandoffV3 = JSON.parse(
  readFileSync("contracts/golden/improvement-release.handoff.json", "utf8"),
);
const { release } = golden;
if (!release) throw new Error("the golden handoff has no release");

const row = (overrides: Partial<NamedProposalRow> = {}): NamedProposalRow => ({
  id: "00000000-0000-4000-8000-000000000001",
  domain: "example.com",
  formerAddresses: null,
  action: "meta_title_update",
  module: "serp-intelligence",
  description: "d",
  rationale: "r",
  options: null,
  selectedOption: null,
  approvedBy: "operator-dashboard",
  approvedAt: new Date("2026-12-20T14:00:00.000Z"),
  createdAt: new Date("2026-12-19T14:00:00.000Z"),
  metadata: { proposalOnly: true, clientUrl: "/roofing" },
  status: "approved",
  executedAt: null,
  siteProposal: true,
  ...overrides,
});
const NONE: PageComparison = { comparedWith: null, unchanged: [], known: [] };
const judge = (
  subject: NamedProposalRow | undefined,
  comparison: PageComparison = NONE,
  overrides: Partial<typeof release> = {},
  digest?: string,
) =>
  judgeImprovement(
    subject,
    {
      proposal_id: row().id,
      payload_digest:
        digest ??
        (subject
          ? buildImprovementProposal(subject, golden.client.id).integrity.payload_digest
          : "0".repeat(64)),
    },
    { ...golden, release: { ...release, ...overrides } },
    comparison,
  );
const stampOf = (contractId: string) => ({
  proposalOnly: true,
  clientUrl: "/roofing",
  release: { contractId, releasedAt: release.ready_at },
});

describe("judgeImprovement", () => {
  it("reads the shared golden handoff, and answers it in the shared shape", () => {
    assertWebsiteFactoryHandoffV3(golden);
    const refs = golden.improvement_refs ?? [];
    const results = refs.map((ref) => ({
      proposal_id: ref.proposal_id,
      ...judge(undefined),
    }));
    assertImprovementResults(results, refs);
    expect(IMPROVEMENT_OUTCOMES).toContain(results[0].outcome);
  });

  it("answers a row that is no site change like one that does not exist", () => {
    expect(judge(row({ siteProposal: false }))).toEqual(judge(undefined));
  });

  it("gives the first failing check, in the contract's order", () => {
    // Every later check fails too, so only the order decides the answer.
    const worst = {
      approvedAt: new Date("2027-01-01T00:00:00.000Z"),
      metadata: stampOf("another"),
    };
    const preview = { target: "preview" as const };
    expect(judge(row({ ...worst, status: "rejected" }), NONE, preview, "f".repeat(64))).toEqual({
      outcome: "not_approved",
    });
    expect(judge(row(worst), NONE, preview, "f".repeat(64)).outcome).toBe("changed_since_import");
    expect(judge(row(worst), NONE, preview).outcome).toBe("not_production");
    expect(judge(row(worst)).outcome).toBe("accepted_after_release");
    expect(judge(row({ metadata: stampOf("another") })).outcome).toBe("released_elsewhere");
  });

  it("knows its own stamp, whether or not it was measured since", () => {
    const metadata = stampOf(golden.contract_id);
    expect(judge(row({ metadata })).outcome).toBe("already_stamped");
    expect(judge(row({ metadata, executedAt: new Date(release.ready_at) })).outcome).toBe(
      "already_stamped",
    );
  });

  it("counts a malformed stamp as another release's, never as none", () => {
    for (const bad of [null, "x", {}, { contractId: 7 }]) {
      const metadata = { proposalOnly: true, clientUrl: "/roofing", release: bad };
      expect(judge(row({ metadata })).outcome).toBe("released_elsewhere");
    }
  });

  it("never stamps again for a release that was withdrawn", () => {
    const metadata = {
      proposalOnly: true,
      clientUrl: "/roofing",
      release_withdrawals: [{ contractId: golden.contract_id }],
    };
    expect(judge(row({ metadata })).outcome).toBe("not_approved");
  });

  it("refuses a proposal recorded after the release, whatever its approval says", () => {
    const createdAt = new Date("2026-12-20T16:00:00.000Z");
    expect(judge(row({ createdAt })).outcome).toBe("accepted_after_release");
  });

  it("compares pages written encoded and not", () => {
    const comparison = { comparedWith: "r0", unchanged: ["/café"], known: ["/café"] };
    const metadata = { proposalOnly: true, clientUrl: "/caf%C3%A9" };
    const routes = [{ path: "/café", content_digest: "a".repeat(64) }];
    expect(judge(row({ metadata }), comparison, { routes }).outcome).toBe("page_unchanged");
  });
});

describe("the label of a stamp", () => {
  const COMPARED: PageComparison = { comparedWith: "r0", unchanged: [], known: ["/", "/gone"] };
  const LATE: PageComparison = { ...NONE, lastNotEarlier: true };
  const at = (clientUrl: string | null, action = "meta_title_update") =>
    row({ action, metadata: { proposalOnly: true, clientUrl } });

  it.each([
    ["a page that changed", at("/"), COMPARED, { outcome: "stamped" }],
    ["no earlier release", at("/"), NONE, { outcome: "stamped", label: "no_baseline" }],
    [
      "a later release already recorded",
      at("/"),
      LATE,
      { outcome: "stamped", label: "last_release_not_earlier" },
    ],
    ["a new page", at("/roofing"), COMPARED, { outcome: "stamped", label: "operator_declared" }],
    ["no page", at(null), COMPARED, { outcome: "stamped", label: "operator_declared" }],
    [
      "a page this release removed",
      at("/gone"),
      COMPARED,
      { outcome: "stamped", label: "operator_declared", pageAbsent: true },
    ],
    [
      "a redirect away from a page",
      at("/old", "page_redirect_301"),
      NONE,
      { outcome: "stamped", label: "operator_declared", pageAbsent: true },
    ],
    [
      "a page in neither release",
      at("/never"),
      COMPARED,
      { outcome: "stamped", label: "page_not_in_release", pageAbsent: true },
    ],
    [
      "a page this first release does not have",
      at("/never"),
      NONE,
      { outcome: "stamped", label: "page_not_in_release", pageAbsent: true },
    ],
  ] as const)("says what is known about %s", (_what, subject, comparison, expected) => {
    expect(judge(subject, comparison)).toEqual(expected);
  });
});

describe("a page that did not change", () => {
  const SAME: PageComparison = { comparedWith: "r0", unchanged: ["/"], known: ["/"] };

  it.each([
    // The digest covers these, so an identical page shows they were not made.
    ["image_alt_text_update", "page_unchanged"],
    ["page_noindex_set", "page_unchanged"],
    ["meta_title_update", "page_unchanged"],
    // These it leaves out by design.
    ["page_speed_optimization", "stamped"],
    ["robots_txt_update", "stamped"],
  ])("answers %s with %s", (action, outcome) => {
    const metadata = { proposalOnly: true, clientUrl: "/" };
    expect(judge(row({ action, metadata }), SAME).outcome).toBe(outcome);
  });
});

describe("productionRelease", () => {
  const at = (contract_id: string, ready_at: string, digest: string, target = "production") => ({
    contract_id,
    release: {
      ...release,
      target: target as "production",
      ready_at,
      routes: [{ path: "/", content_digest: digest.repeat(64) }],
    },
  });
  const first = at("r1", "2026-12-01T00:00:00Z", "a");
  const stored = (contract: ReturnType<typeof at>, before: unknown = {}) => ({
    last_production_release: JSON.parse(
      JSON.stringify(productionRelease(contract, before).record ?? null),
    ),
  });

  it("records a production release and compares the next one with it", () => {
    const config = stored(first);
    expect(productionRelease(first, {}).comparison.comparedWith).toBeNull();
    expect(
      productionRelease(at("r2", "2026-12-02T00:00:00Z", "a"), config).comparison,
    ).toMatchObject({ comparedWith: "r1", unchanged: ["/"], known: ["/"] });
    expect(
      productionRelease(at("r2", "2026-12-02T00:00:00Z", "b"), config).comparison.unchanged,
    ).toEqual([]);
  });

  it("records no preview, no older release and no repeat", () => {
    const config = stored(first);
    for (const contract of [
      at("p", "2026-12-02T00:00:00Z", "b", "preview"),
      at("r0", "2026-11-30T00:00:00Z", "b"),
      at("tie", "2026-12-01T00:00:00Z", "b"),
      first,
    ]) {
      expect(productionRelease(contract, config).record).toBeUndefined();
    }
  });

  it("says when the stored release is the later one, however late this one arrives", () => {
    const { comparison } = productionRelease(at("r0", "2026-11-30T00:00:00Z", "b"), stored(first));
    expect(comparison).toMatchObject({ comparedWith: null, lastNotEarlier: true });
  });

  it("judges a repeat by what the release was first compared with, not by itself", () => {
    const second = at("r2", "2026-12-02T00:00:00Z", "b");
    const config = stored(second, stored(first));
    expect(productionRelease(second, config).comparison).toMatchObject({
      comparedWith: "r1",
      unchanged: [],
    });
  });

  it("compares nothing with a withdrawn release, or with a record it cannot read", () => {
    const withdrawn = {
      last_production_release: { ...stored(first).last_production_release, withdrawn: true },
    };
    const next = at("r2", "2026-12-02T00:00:00Z", "a");
    for (const config of [withdrawn, { last_production_release: "x" }, null, {}]) {
      const { comparison, record } = productionRelease(next, config);
      expect(comparison.comparedWith).toBeNull();
      expect(record?.contractId).toBe("r2");
    }
    expect(readLastProductionRelease({ last_production_release: { contractId: "x" } })).toBeNull();
  });
});
