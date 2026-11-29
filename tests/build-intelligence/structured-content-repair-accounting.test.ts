/* L9_META
 * layer: test
 * role: service_unit_test
 * status: active
 */

/**
 * Repair accounting and deterministic fixes (ADR-0019; campaign 8 lane SB-2b).
 *
 * The route's one authored repair is spent only on findings that need
 * authoring. Findings that need none are fixed by kind change or removal
 * before any repair; the deterministic remediation removes only what the
 * verdict flags; and the repair prompt carries the previous draft and names
 * the sections to change. Real DeepSeek client, fake transport, recorded
 * thin-facts copy.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type PageContentContractArtifact,
  type PageContentContractRoute,
  type PageContentContractV1,
  type StructuredContentRoute,
  sealIntelligenceArtifact,
  WEBSITE_INTELLIGENCE_SCHEMAS,
} from "@quantum-l9/bot-interop";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  deterministicVerdict,
  type RouteValidationVerdict,
} from "../../src/build-intelligence/content-validator.js";
import {
  applyDeterministicRemediation,
  applyKindOnlyFixes,
  createStructuredContentPackageWithEvidence,
} from "../../src/build-intelligence/structured-content.js";
import { fakeDeepSeekLlm } from "./fixtures/fake-deepseek.js";
import { THIN_FACTS_CONTRACT, THIN_FACTS_REPLIES } from "./fixtures/thin-facts-plumbing.js";

vi.mock("../../src/core/logger.js", () => ({
  createModuleLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

const CLIENT = "harbor-lane";
const BUILD = "build-sb2b-repair";
const HOME = THIN_FACTS_CONTRACT[0] as PageContentContractRoute;
const HOME_REPLY = THIN_FACTS_REPLIES[0] as StructuredContentRoute;
const GENERATION_SYSTEM = "You are the sole owner of final website prose";
const PASS = {
  seo_blueprint_passed: true,
  contract_passed: true,
  passes: [{ criterion: "search_intent", detail: "the copy names the services searched for" }],
};

function contractFor(routes: PageContentContractRoute[]): PageContentContractArtifact {
  const ref = {
    artifact_type: "website_build_blueprint" as const,
    artifact_id: "x",
    payload_digest: "y",
  };
  return sealIntelligenceArtifact({
    artifact_type: "page_content_contract",
    client_id: CLIENT,
    build_id: BUILD,
    producer: { repo: "Website-Bot", version: "1.0.0" },
    payload: {
      schema: WEBSITE_INTELLIGENCE_SCHEMAS.pageContentContract,
      compiler: { name: "website-content-contract-compiler", version: "1.0.0", warnings: [] },
      inputs: {
        website_build_blueprint: ref,
        seo_content_blueprint: { ...ref, artifact_type: "seo_content_blueprint" },
        business_facts_digest: "abc",
      },
      routes,
    } as PageContentContractV1,
  });
}

/** The recorded home reply with its services list edited by `edit`. */
function homeWith(edit: (route: StructuredContentRoute) => void): StructuredContentRoute {
  const route = structuredClone(HOME_REPLY);
  edit(route);
  return route;
}

function servicesList(route: StructuredContentRoute): string[] {
  const block = route.sections.find((section) => section.section_id === "services")?.blocks[0];
  if (block?.kind !== "bullets") throw new Error("fixture: services list missing");
  return block.items;
}

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sb2b-repair-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** Generation returns `drafts[n]` for the n-th generation call; the judge passes. */
function model(drafts: StructuredContentRoute[]) {
  const generationPrompts: string[] = [];
  const fake = fakeDeepSeekLlm(
    ({ system, user }) => {
      if (!system.startsWith(GENERATION_SYSTEM)) return PASS;
      generationPrompts.push(user);
      const draft = drafts[Math.min(generationPrompts.length - 1, drafts.length - 1)];
      return structuredClone(draft);
    },
    join(dir, "ledger"),
  );
  return { llm: fake.llm, generationPrompts };
}

async function produce(drafts: StructuredContentRoute[]) {
  const fake = model(drafts);
  const result = await createStructuredContentPackageWithEvidence(
    { client_id: CLIENT, build_id: BUILD, page_content_contract: contractFor([HOME]) },
    { llm: fake.llm, resume: false, judgeEnforcement: "advisory" },
  );
  return { ...result, generationPrompts: fake.generationPrompts };
}

describe("deterministic fixes spend no authored repair", () => {
  it("drops a list item that exactly repeats another item of the same route, without regenerating", async () => {
    const original = servicesList(HOME_REPLY);
    const duplicated = homeWith((route) => {
      servicesList(route).push(original[0] as string);
    });
    const { artifact, evidence, generationPrompts } = await produce([duplicated]);
    expect(generationPrompts).toHaveLength(1);
    expect(evidence.repair_attempts).toBe(0);
    const sealed = artifact.payload.routes[0] as StructuredContentRoute;
    expect(servicesList(sealed)).toEqual(original);
  });

  it("converts an unsupported quote to a paragraph with the same words, without regenerating", async () => {
    const text = "Harbor Lane Plumbing fixed the leak under our kitchen sink in an afternoon.";
    const quoted = homeWith((route) => {
      const services = route.sections.find((section) => section.section_id === "services");
      services?.blocks.push({ kind: "quote", text, attribution: "A happy customer" });
    });
    const { artifact, evidence, generationPrompts } = await produce([quoted]);
    expect(generationPrompts).toHaveLength(1);
    expect(evidence.repair_attempts).toBe(0);
    const blocks = (artifact.payload.routes[0] as StructuredContentRoute).sections.flatMap(
      (section) => section.blocks,
    );
    expect(blocks).toContainEqual({ kind: "paragraph", text });
    expect(blocks.some((block) => block.kind === "quote")).toBe(false);
    expect(JSON.stringify(artifact.payload.routes)).not.toContain("A happy customer");
  });

  it("only ever changes a block's kind or removes text: it adds no words", () => {
    const route = homeWith((draft) => {
      servicesList(draft).push(servicesList(draft)[1] as string);
    });
    const before = JSON.stringify(route).length;
    const applied = applyKindOnlyFixes(route, [
      `DUPLICATE_CONTENT: sections.services.blocks[0].items[3] (item) repeats sections.services.blocks[0].items[1] (100% 3-word-shingle similarity, limit 60%): "x". Rewrite it.`,
    ]);
    expect(applied).toEqual(["sections.services.blocks[0].items[3]: exact duplicate dropped"]);
    expect(JSON.stringify(route).length).toBeLessThan(before);
  });

  it("does not drop a near (not exact) duplicate: that needs authoring", () => {
    const route = homeWith((draft) => {
      servicesList(draft).push(`${servicesList(draft)[1]} today`);
    });
    const applied = applyKindOnlyFixes(route, [
      `DUPLICATE_CONTENT: sections.services.blocks[0].items[3] (item) repeats sections.services.blocks[0].items[1] (90% 3-word-shingle similarity, limit 60%): "x". Rewrite it.`,
    ]);
    expect(applied).toEqual([]);
    expect(servicesList(route)).toHaveLength(4);
  });
});

describe("the deterministic remediation removes only what the verdict flags", () => {
  const clean: RouteValidationVerdict = {
    route_id: HOME.route_id,
    contract_passed: true,
    seo_blueprint_passed: true,
    unsupported_claims: [],
    failed_requirements: [],
  };

  it("leaves a hedged mention the grounding check accepted intact (no broken prose)", () => {
    const route = homeWith((draft) => {
      const hero = draft.sections[0];
      hero?.blocks.push({
        kind: "paragraph",
        text: "We will come the same day when the schedule allows.",
      });
    });
    const before = JSON.stringify(route);
    applyDeterministicRemediation(route, clean, HOME);
    expect(JSON.stringify(route)).toBe(before);
    expect(JSON.stringify(route)).toContain("come the same day when");
  });

  it("still removes a claim the grounding check flags", () => {
    const route = homeWith((draft) => {
      draft.sections[0]?.blocks.push({
        kind: "paragraph",
        text: "Every repair is guaranteed and our plumbers are certified.",
      });
    });
    const verdict = deterministicVerdict(route, HOME);
    expect(verdict.unsupported_claims.length).toBeGreaterThan(0);
    applyDeterministicRemediation(route, { ...clean, contract_passed: false, ...verdict }, HOME);
    expect(deterministicVerdict(route, HOME).unsupported_claims).toEqual([]);
  });
});

describe("the authored repair carries the previous draft and names the sections to change", () => {
  it("sends previous_draft and sections_to_change for a located failure", async () => {
    // A near-duplicate list item needs authoring: the one repair runs.
    const near = homeWith((route) => {
      const items = servicesList(route);
      items.push(`${items[1]} at any hour`);
    });
    const { evidence, generationPrompts } = await produce([near, HOME_REPLY]);
    expect(evidence.repair_attempts).toBe(1);
    const repair = JSON.parse(generationPrompts[1]?.split("\n\n---\n")[0] ?? "{}") as {
      repair_instructions?: {
        previous_draft?: StructuredContentRoute;
        sections_to_change?: string[];
        keep_verbatim?: string;
      };
    };
    expect(repair.repair_instructions?.previous_draft?.route_id).toBe(HOME.route_id);
    expect(repair.repair_instructions?.sections_to_change).toEqual(["services"]);
    expect(repair.repair_instructions?.keep_verbatim).toContain("NOT in sections_to_change");
  });

  it("freezes nothing when a failure cannot be located to a section (an unsupported claim is route-wide)", async () => {
    // A located near-duplicate in "services" plus an unverified credential
    // claim in "hero": the claim names no section, so no section may be held
    // verbatim, or the repair could not remove it.
    const mixed = homeWith((route) => {
      const items = servicesList(route);
      items.push(`${items[1]} at any hour`);
      route.sections[0]?.blocks.push({
        kind: "paragraph",
        text: "Every repair is guaranteed and our plumbers are certified.",
      });
    });
    const { evidence, generationPrompts } = await produce([mixed, HOME_REPLY]);
    expect(evidence.repair_attempts).toBe(1);
    const repair = JSON.parse(generationPrompts[1]?.split("\n\n---\n")[0] ?? "{}") as {
      repair_instructions?: { sections_to_change?: string[]; keep_verbatim?: string };
    };
    expect(repair.repair_instructions?.sections_to_change).toBeUndefined();
    expect(repair.repair_instructions?.keep_verbatim).toContain("change only what the failures");
  });
});
