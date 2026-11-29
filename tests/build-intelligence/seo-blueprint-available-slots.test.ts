/* L9_META
 * layer: test
 * role: service_unit_test
 * status: active
 */

/**
 * WB-2b A2: a requirement may target only the slots its route can present
 * (bot-interop `available_slots`). Driven through the REAL DeepSeek
 * build-intelligence client with a recorded transport, so the bounded repair
 * is a real second HTTP call carrying the rejection, not a test double.
 * No network, no paid call.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ContentSlot,
  FIRST_PARTY_AUTHORITY_SCHEMA,
  type SEOContentBlueprintRequestRoute,
} from "@quantum-l9/bot-interop";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDeepSeekBuildIntelligenceLlm } from "../../src/build-intelligence/deepseek-llm.js";
import {
  AVAILABLE_SLOTS_RULE,
  batchOutputContract,
} from "../../src/build-intelligence/seo-blueprint-output-contract.js";
import {
  createSEOContentBlueprintWithEvidence,
  SEO_CONTENT_BLUEPRINT_BATCH_INVALID_CODE,
  SeoContentBlueprintBatchInvalidError,
} from "../../src/build-intelligence/seo-content-blueprint.js";
import { answerBlueprintPrompt } from "./fixtures/contract-following-model.js";

vi.mock("../../src/core/logger.js", () => ({
  createModuleLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

const REJECTED = "Your previous response was rejected";

/** The five QAP routes, each with the slots its sections present. */
const QAP_ROUTES: SEOContentBlueprintRequestRoute[] = [
  {
    route_id: "home",
    path: "/",
    purpose: "primary landing",
    available_slots: ["primary_offer", "service_overview", "process", "conversion"],
  },
  {
    route_id: "crm-transformation",
    path: "/crm-transformation",
    purpose: "service",
    available_slots: ["primary_offer", "service_overview", "conversion"],
  },
  {
    route_id: "revops",
    path: "/revops",
    purpose: "service",
    available_slots: ["primary_offer", "service_overview", "conversion"],
  },
  {
    route_id: "how-it-works",
    path: "/how-it-works",
    purpose: "process",
    available_slots: ["primary_offer", "process", "conversion"],
  },
  {
    route_id: "contact",
    path: "/contact",
    purpose: "conversion",
    available_slots: ["conversion"],
  },
];

type ReplyRoute = { route_id: string; requirements: Array<{ target_slots: ContentSlot[] }> };

/** A contract-following reply whose requirements target `slotsFor(route)`. */
function replyWith(userPrompt: string, slotsFor: (routeId: string) => ContentSlot[]): string {
  const reply = answerBlueprintPrompt(userPrompt) as { routes?: ReplyRoute[] };
  const prompt = JSON.parse(userPrompt) as { task: string };
  if (prompt.task === "seo_content_blueprint_batch") {
    for (const route of reply.routes ?? []) {
      for (const requirement of route.requirements) {
        requirement.target_slots = slotsFor(route.route_id);
      }
    }
  }
  return JSON.stringify(reply);
}

function available(routeId: string, routes = QAP_ROUTES): ContentSlot[] {
  return [...(routes.find((route) => route.route_id === routeId)?.available_slots ?? [])];
}

describe("SEOContentBlueprint — requirements target only available slots", () => {
  let ledgerDir: string;
  beforeEach(() => {
    ledgerDir = mkdtempSync(join(tmpdir(), "available-slots-spend-"));
  });
  afterEach(() => {
    rmSync(ledgerDir, { recursive: true, force: true });
  });

  /**
   * Runs the blueprint with a transport whose batch-1 replies come from
   * `batchOneReply(callIndex)`; every other batch reply is compliant.
   */
  async function run(
    batchOneReply: (batchOneCall: number) => (routeId: string) => ContentSlot[],
    routes: SEOContentBlueprintRequestRoute[] = QAP_ROUTES,
  ) {
    const prompts: string[] = [];
    let batchOneCalls = 0;
    const transport = vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as {
        messages: Array<{ role: string; content: string }>;
      };
      const userPrompt = body.messages.find((m) => m.role === "user")?.content ?? "";
      prompts.push(userPrompt);
      // A repair prompt is the original prompt plus a rejection suffix.
      const original = userPrompt.split("\n\n---\n")[0] ?? userPrompt;
      const prompt = JSON.parse(original) as {
        task: string;
        current_batch?: Array<{ route_id: string }>;
      };
      const isBatchOne =
        prompt.task === "seo_content_blueprint_batch" &&
        prompt.current_batch?.[0]?.route_id === routes[0]?.route_id;
      let slotsFor = (routeId: string) => available(routeId, routes).slice(0, 1);
      if (isBatchOne) {
        batchOneCalls += 1;
        slotsFor = batchOneReply(batchOneCalls);
      }
      const content = replyWith(original, (routeId) => {
        const slots = slotsFor(routeId);
        return slots.length > 0 ? slots : ["primary_offer"];
      });
      return new Response(
        JSON.stringify({
          choices: [{ finish_reason: "stop", message: { content } }],
          usage: { completion_tokens: Math.ceil(content.length / 4) },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });
    const llm = createDeepSeekBuildIntelligenceLlm({
      env: { DEEPSEEK_API_KEY: "test-key" },
      transport,
      ledgerDir,
    });
    const result = createSEOContentBlueprintWithEvidence(
      {
        client_id: "quantum-ai-partners",
        build_id: "qap-available-slots",
        first_party_authority: {
          schema: FIRST_PARTY_AUTHORITY_SCHEMA,
          market_research: "not_requested",
          domain_spec_digest: "cd".repeat(32),
          donor_count: 0,
        },
        routes,
        business_facts: [],
      },
      { llm },
    );
    return { result, prompts, transport };
  }

  // Batch 1 targets `faq` on /how-it-works, which presents no FAQ section.
  const faqOnHowItWorks = (routeId: string): ContentSlot[] =>
    routeId === "how-it-works" ? ["faq"] : available(routeId).slice(0, 1);
  const compliant = (routeId: string): ContentSlot[] => available(routeId).slice(0, 1);

  it("tells the model each batch route's available slots, rendered as a schema rule", async () => {
    const { result, prompts } = await run(() => compliant);
    await result;
    const batchPrompts = prompts
      .map((prompt) => JSON.parse(prompt) as Record<string, unknown>)
      .filter((prompt) => prompt.task === "seo_content_blueprint_batch");
    expect(batchPrompts).toHaveLength(2);
    const [batchOne, batchTwo] = batchPrompts;
    if (!batchOne || !batchTwo) throw new Error("expected two batch prompts");
    const first = batchOne.output_contract as {
      rules: string[];
      available_slots_by_route: Record<string, ContentSlot[]>;
    };
    expect(first.rules).toContain(AVAILABLE_SLOTS_RULE);
    expect(first.available_slots_by_route).toEqual({
      home: available("home"),
      "crm-transformation": available("crm-transformation"),
      revops: available("revops"),
      "how-it-works": available("how-it-works"),
    });
    expect(
      (batchTwo.output_contract as { available_slots_by_route: unknown }).available_slots_by_route,
    ).toEqual({ contact: ["conversion"] });
  });

  it("repairs a requirement aimed at an unavailable slot inside the batch's bounded repair", async () => {
    const { result, prompts, transport } = await run((call) =>
      call === 1 ? faqOnHowItWorks : compliant,
    );
    const { artifact } = await result;
    // intent plan, batch 1, batch 1 repair, batch 2: the repair is the batch's
    // own, not a later pass.
    expect(transport).toHaveBeenCalledTimes(4);
    const repair = prompts[2] ?? "";
    expect(repair).toContain(REJECTED);
    expect(repair).toContain(
      'route "how-it-works" requirement "how-it-works-requirements-requirement_id" targets faq, which the route cannot present (available_slots: primary_offer, process, conversion)',
    );
    expect(prompts[3]).not.toContain(REJECTED);
    for (const route of artifact.payload.routes) {
      const allowed = new Set(available(route.route_id));
      for (const requirement of route.requirements) {
        for (const slot of requirement.target_slots) expect(allowed.has(slot)).toBe(true);
      }
    }
  });

  it("fails the batch typed when the repair still targets an unavailable slot", async () => {
    const { result, transport } = await run(() => faqOnHowItWorks);
    const error = await result.catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(SeoContentBlueprintBatchInvalidError);
    expect((error as SeoContentBlueprintBatchInvalidError).code).toBe(
      SEO_CONTENT_BLUEPRINT_BATCH_INVALID_CODE,
    );
    expect((error as Error).message).toMatch(
      /^Batch 1 failed validation after its bounded repair: .*Requirement target_slots outside available_slots: .*"how-it-works".*faq/,
    );
    // intent plan, batch 1, its one repair; batch 2 is never asked.
    expect(transport).toHaveBeenCalledTimes(3);
  });

  it("leaves target slots unconstrained when the request carries no available_slots", async () => {
    const legacy = QAP_ROUTES.map(({ available_slots: _omitted, ...route }) => route);
    const { result, prompts, transport } = await run(() => () => ["faq"], legacy);
    await result;
    expect(transport).toHaveBeenCalledTimes(3);
    for (const prompt of prompts) {
      expect(prompt).not.toContain(REJECTED);
      expect(prompt).not.toContain("available_slots");
    }
  });

  it("constrains only the routes that carry available_slots in a mixed batch", async () => {
    // home and revops are unconstrained; their requirements target faq,
    // which no constrained route could present, and the batch still seals.
    const mixed = QAP_ROUTES.map((route) =>
      route.route_id === "home" || route.route_id === "revops"
        ? { route_id: route.route_id, path: route.path, purpose: route.purpose }
        : route,
    );
    const { result, prompts, transport } = await run(
      () => (routeId) =>
        routeId === "home" || routeId === "revops" ? ["faq"] : available(routeId).slice(0, 1),
      mixed,
    );
    await result;
    expect(transport).toHaveBeenCalledTimes(3);
    for (const prompt of prompts) expect(prompt).not.toContain(REJECTED);
    const batchOne = JSON.parse(prompts[1] ?? "{}") as {
      output_contract: { rules: string[]; available_slots_by_route: Record<string, unknown> };
    };
    expect(Object.keys(batchOne.output_contract.available_slots_by_route).sort()).toEqual([
      "crm-transformation",
      "how-it-works",
    ]);
    // The rule the model reads says an unlisted route is unconstrained.
    expect(AVAILABLE_SLOTS_RULE).toContain("not listed there is unconstrained");
    expect(batchOne.output_contract.rules).toContain(AVAILABLE_SLOTS_RULE);
  });

  it("keeps a __proto__ route id in the serialized slot map", () => {
    const contract = batchOutputContract({
      availableSlotsByRoute: new Map([["__proto__", ["conversion"] as ContentSlot[]]]),
    });
    const serialized = JSON.parse(JSON.stringify(contract)) as {
      available_slots_by_route: Record<string, unknown>;
    };
    expect(Object.keys(serialized.available_slots_by_route)).toEqual(["__proto__"]);
    expect(contract.rules).toContain(AVAILABLE_SLOTS_RULE);
  });

  it("renders the unconstrained batch contract exactly when no route is constrained", () => {
    expect(batchOutputContract({})).toEqual(batchOutputContract());
    expect(batchOutputContract({ availableSlotsByRoute: new Map() })).toEqual(
      batchOutputContract(),
    );
    expect(batchOutputContract().rules).not.toContain(AVAILABLE_SLOTS_RULE);
    expect(batchOutputContract()).not.toHaveProperty("available_slots_by_route");
  });
});
