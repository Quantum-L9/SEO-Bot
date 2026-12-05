/* L9_META
 * layer: test
 * role: service_unit_test
 * status: active
 */

/**
 * Campaign 8 SB-1 acceptance (RC1, RC4), on the real producer and the real
 * DeepSeek client over a fake transport. No live call, no spend.
 *
 *  1. A five-route package where route 3 gets one injected 503 and one blank
 *     JSON reply seals; routes 1 and 2 are not regenerated; no repair is spent
 *     on the injections.
 *  2. A repeated request after a mid-package failure resumes at the failed
 *     route with zero provider calls for the accepted routes.
 *  3. Run evidence validates for a run that includes a judge re-ask.
 */

import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ArtifactRef,
  type PageContentContractArtifact,
  type PageContentContractRoute,
  type PageContentContractV1,
  type StructuredContentRoute,
  sealIntelligenceArtifact,
  WEBSITE_INTELLIGENCE_SCHEMAS,
} from "@quantum-l9/bot-interop";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createDeepSeekBuildIntelligenceLlm,
  DeepSeekTransportError,
} from "../../src/build-intelligence/deepseek-llm.js";
import {
  _resetRunEvidenceStore,
  getRunLlmAuditFor,
  getRunProviderAttempts,
  recordProviderAttempts,
  recordStructuredContentLeg,
} from "../../src/build-intelligence/run-evidence-store.js";
import { runIdFor } from "../../src/build-intelligence/run-llm-audit.js";
import { createStructuredContentPackageWithEvidence } from "../../src/build-intelligence/structured-content.js";
import {
  _setStructuredContentResumeRootForTests,
  fileStructuredContentResumeStore,
  RESUME_TTL_MS,
} from "../../src/build-intelligence/structured-content-resume.js";
import { LlmRunRecorder } from "../../src/services/llm-run-recorder.js";

vi.mock("../../src/core/logger.js", () => ({
  createModuleLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

/* ── A five-route contract with route-specific copy ──────────────────────────── */

const CLIENT = "qap";
const BUILD = "qap-sb1-resume";

const dummyRef: ArtifactRef = {
  artifact_type: "website_build_blueprint",
  artifact_id: "x",
  payload_digest: "y",
};

const FACTS = [
  {
    fact_id: "f-name",
    key: "company_name",
    value: "Quantum AI Partners",
    verified: true as const,
    source_refs: ["spec"],
  },
  {
    fact_id: "f-model",
    key: "delivery_model",
    value: "remote-first consulting",
    verified: true as const,
    source_refs: ["spec"],
  },
];

/**
 * Each route's own vocabulary, so no body sentence repeats across routes, and
 * its own subject detail, so no route restates another's information
 * (campaign 10, F-009: different wording is not different information).
 */
const ROUTES = [
  {
    id: "home",
    path: "/",
    topic: "crm transformation",
    noun: "harbor",
    verb: "anchors",
    detail:
      "Legacy objects, custom fields and stale integrations get mapped before any migration starts.",
  },
  {
    id: "deduplication",
    path: "/deduplication",
    topic: "account deduplication",
    noun: "orchard",
    verb: "prunes",
    detail:
      "Matching rules compare domains, billing addresses and parent hierarchies to merge twin accounts.",
  },
  {
    id: "forecasting",
    path: "/forecasting",
    topic: "pipeline forecasting",
    noun: "compass",
    verb: "steers",
    detail:
      "Weighted stages, slipped close dates and historical win rates feed a weekly commit number.",
  },
  {
    id: "enablement",
    path: "/enablement",
    topic: "seller enablement",
    noun: "workshop",
    verb: "equips",
    detail:
      "Playbooks, call recordings and objection libraries become onboarding curricula for new sellers.",
  },
  {
    id: "data-quality",
    path: "/data-quality",
    topic: "data quality",
    noun: "lantern",
    verb: "reveals",
    detail:
      "Validation checks flag blank industries, malformed emails and orphaned contacts every night.",
  },
] as const;

type RouteSpec = (typeof ROUTES)[number];

function contractRoute(spec: RouteSpec): PageContentContractRoute {
  const section = (sectionId: string) => ({
    section_id: sectionId,
    component_class: sectionId,
    objective: `explain ${sectionId}`,
    slots: ["service_overview" as const],
    content_requirements: {
      requirement_ids: [`${spec.id}-${sectionId}`],
      topics: [spec.topic],
      entities: ["revenue operations"],
      questions: [],
    },
    allowed_fact_ids: ["f-name", "f-model"],
    proof_requirements: [],
    acceptance_tests: [],
  });
  return {
    route_id: spec.id,
    path: spec.path,
    purpose: spec.topic,
    search_context: {
      primary_intent: "hire",
      secondary_intents: [],
      primary_query: `${spec.topic} consulting`,
      supporting_queries: [],
      topics: [spec.topic],
      entities: ["revenue operations"],
    },
    metadata_requirements: { title: ["name the service"], description: ["<160 chars"] },
    business_facts: FACTS,
    sections: [section("hero"), section("process")],
    internal_link_requirements: [],
    forbidden_claims: [],
    acceptance_tests: [],
  };
}

function contract(): PageContentContractArtifact {
  const payload: PageContentContractV1 = {
    schema: WEBSITE_INTELLIGENCE_SCHEMAS.pageContentContract,
    compiler: { name: "website-content-contract-compiler", version: "1.0.0", warnings: [] },
    inputs: {
      website_build_blueprint: dummyRef,
      seo_content_blueprint: { ...dummyRef, artifact_type: "seo_content_blueprint" },
      business_facts_digest: "abc",
    },
    routes: ROUTES.map(contractRoute),
  };
  return sealIntelligenceArtifact({
    artifact_type: "page_content_contract",
    client_id: CLIENT,
    build_id: BUILD,
    producer: { repo: "Website-Bot", version: "1.0.0" },
    payload,
  });
}

function routeCopy(spec: RouteSpec): StructuredContentRoute {
  const { id, topic, noun, verb } = spec;
  return {
    route_id: id,
    path: spec.path,
    metadata: {
      title: `Quantum AI Partners ${topic}`,
      description: `${topic} for revenue operations teams`,
    },
    sections: [
      {
        section_id: "hero",
        heading: `${topic} that ${verb} the ${noun}`,
        blocks: [
          {
            kind: "paragraph",
            text: `Quantum AI Partners treats ${topic} like a ${noun}: the practice ${verb} revenue operations through remote-first consulting.`,
          },
          { kind: "paragraph", text: spec.detail },
        ],
      },
      {
        section_id: "process",
        heading: `How the ${noun} works`,
        blocks: [
          {
            kind: "steps",
            items: [
              `First the ${noun} review maps where ${topic} stalls inside revenue operations.`,
              `Then the ${noun} plan ${verb} each ${topic} decision with the owners who make it.`,
            ],
          },
        ],
      },
    ],
    faqs: [],
    internal_links: [],
    schema_content_inputs: {},
  };
}

/* ── Fake DeepSeek transport with per-route fault injection ──────────────────── */

const PASS = {
  seo_blueprint_passed: true,
  contract_passed: true,
  unsupported_claims: [],
  failed_requirements: [],
};

function body(content: string, finishReason = "stop"): Response {
  return new Response(
    JSON.stringify({
      choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: finishReason }],
      usage: { prompt_tokens: 2_000, completion_tokens: 400, total_tokens: 2_400 },
    }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
}

type Fault = () => Response;

/**
 * `generationFaults[routeId]` and `validationFaults[routeId]` are consumed in
 * order before the healthy reply. `failRoute` answers that route's generation
 * with a non-retryable 400 every time.
 */
function deepSeek(options: {
  generationFaults?: Record<string, Fault[]>;
  validationFaults?: Record<string, Fault[]>;
  failRoute?: string;
}) {
  const dispatches: Array<{ kind: "generation" | "validation"; routeId: string }> = [];
  const queues = (faults: Record<string, Fault[]> = {}) =>
    Object.fromEntries(Object.entries(faults).map(([key, list]) => [key, [...list]]));
  const generationFaults = queues(options.generationFaults);
  const validationFaults = queues(options.validationFaults);
  const transport = vi.fn(async (_url: string, init: RequestInit) => {
    const request = JSON.parse(String(init.body)) as { messages: Array<{ content: string }> };
    const system = request.messages[0]?.content ?? "";
    const user = request.messages[1]?.content ?? "";
    const generation = system.includes("sole owner of final website prose");
    // Both prompts carry the route under contract_route; earlier-route copy
    // quoted in a generation prompt names other routes, so match on this key.
    const prompt = JSON.parse(user.split("\n\n---\n")[0] ?? "{}") as {
      contract_route?: { route_id?: string };
    };
    const spec = ROUTES.find((candidate) => candidate.id === prompt.contract_route?.route_id);
    if (!spec) throw new Error("request names no known route");
    dispatches.push({ kind: generation ? "generation" : "validation", routeId: spec.id });
    if (generation) {
      if (options.failRoute === spec.id) return new Response("bad request", { status: 400 });
      const fault = generationFaults[spec.id]?.shift();
      if (fault) return fault();
      return body(JSON.stringify(routeCopy(spec)));
    }
    const fault = validationFaults[spec.id]?.shift();
    if (fault) return fault();
    return body(JSON.stringify(PASS));
  });
  const llm = createDeepSeekBuildIntelligenceLlm({
    env: { DEEPSEEK_API_KEY: "test-key" },
    transport,
    ledgerDir,
    sleep: () => Promise.resolve(),
  });
  const count = (kind: "generation" | "validation", routeId: string) =>
    dispatches.filter((entry) => entry.kind === kind && entry.routeId === routeId).length;
  return { llm, transport, dispatches, count };
}

function produce(llm: ReturnType<typeof deepSeek>["llm"], recorder: LlmRunRecorder) {
  return createStructuredContentPackageWithEvidence(
    { client_id: CLIENT, build_id: BUILD, page_content_contract: contract() },
    { llm, recorder },
  );
}

/** Record the leg as the API does, then read the validated run evidence back. */
function recordRun(
  evidence: Awaited<ReturnType<typeof produce>>["evidence"],
  recorder: LlmRunRecorder,
) {
  recordProviderAttempts({ client_id: CLIENT, build_id: BUILD, recorder });
  recordStructuredContentLeg({ client_id: CLIENT, build_id: BUILD, evidence, recorder });
  recorder.close();
  return {
    audit: getRunLlmAuditFor(CLIENT, BUILD),
    attempts: getRunProviderAttempts(runIdFor(CLIENT, BUILD)),
  };
}

let ledgerDir: string;
let resumeRoot: string;
beforeEach(() => {
  ledgerDir = mkdtempSync(join(tmpdir(), "sb1-ledger-"));
  resumeRoot = mkdtempSync(join(tmpdir(), "sb1-resume-"));
  _setStructuredContentResumeRootForTests(resumeRoot);
  _resetRunEvidenceStore();
});
afterEach(() => {
  _setStructuredContentResumeRootForTests(undefined);
  rmSync(ledgerDir, { recursive: true, force: true });
  rmSync(resumeRoot, { recursive: true, force: true });
});

const storedRecordFiles = () =>
  readdirSync(resumeRoot, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name));

/* ── 1. Transport faults on route 3 of 5 ─────────────────────────────────────── */

describe("SB-1 acceptance — provider faults on route 3 of 5 do not fail the package", () => {
  it("seals after one injected 503 and one blank JSON reply, regenerating nothing and spending no repair", async () => {
    const fake = deepSeek({
      generationFaults: {
        forecasting: [() => new Response("overloaded", { status: 503 }), () => body("   ")],
      },
    });
    const recorder = new LlmRunRecorder(runIdFor(CLIENT, BUILD));

    const { artifact, evidence } = await produce(fake.llm, recorder);

    expect(artifact.payload.routes.map((route) => route.route_id)).toEqual(
      ROUTES.map((route) => route.id),
    );
    // Routes 1 and 2 were generated exactly once and never again.
    expect(fake.count("generation", "home")).toBe(1);
    expect(fake.count("generation", "deduplication")).toBe(1);
    // Route 3: the 503, the blank reply, then the healthy reply.
    expect(fake.count("generation", "forecasting")).toBe(3);
    // No repair anywhere: the injections were transport, not content.
    expect(evidence.repaired_route_ids).toEqual([]);
    expect(evidence.repair_attempts).toBe(0);
    const route3 = evidence.route_results.find((route) => route.route_id === "forecasting");
    expect(route3).toMatchObject({ generation_calls: 1, repair_attempts: 0, resumed: false });

    const receipts = recorder
      .providerAttemptReceipts()
      .filter(
        (receipt) =>
          receipt.operation === "STRUCTURED_CONTENT_GENERATION" &&
          receipt.purpose === "structured-content:forecasting",
      );
    expect(
      receipts.map((receipt) => [receipt.attempt, receipt.transport_retry, receipt.outcome]),
    ).toEqual([
      ["initial", 0, "TRANSPORT_ERROR"],
      ["initial", 1, "BLANK_REPLY"],
      ["initial", 2, "OK"],
    ]);
    expect(receipts.every((receipt) => typeof receipt.duration_ms === "number")).toBe(true);

    // Run evidence and the attempts ledger both validate for this run.
    const { audit, attempts } = recordRun(evidence, recorder);
    expect(audit?.operations.STRUCTURED_CONTENT_GENERATION).toHaveLength(5);
    expect(attempts?.attempts.filter((entry) => entry.outcome === "BLANK_REPLY")).toHaveLength(1);
    // A sealed package leaves no resume state behind.
    expect(storedRecordFiles()).toEqual([]);
  });
});

/* ── 2. Resume after a mid-package failure ───────────────────────────────────── */

describe("SB-1 acceptance — a repeated request resumes at the failed route", () => {
  it("makes zero provider calls for the routes accepted before the failure", async () => {
    const failing = deepSeek({ failRoute: "forecasting" });
    await expect(produce(failing.llm, new LlmRunRecorder("first"))).rejects.toBeInstanceOf(
      DeepSeekTransportError,
    );
    // A 400 is not retried, and a transport failure never spends the repair.
    expect(failing.count("generation", "forecasting")).toBe(1);
    expect(storedRecordFiles()).toHaveLength(2);

    const healthy = deepSeek({});
    const recorder = new LlmRunRecorder(runIdFor(CLIENT, BUILD));
    const { artifact, evidence } = await produce(healthy.llm, recorder);

    for (const accepted of ["home", "deduplication"]) {
      expect(healthy.count("generation", accepted), accepted).toBe(0);
      expect(healthy.count("validation", accepted), accepted).toBe(0);
    }
    for (const remaining of ["forecasting", "enablement", "data-quality"]) {
      expect(healthy.count("generation", remaining), remaining).toBe(1);
    }
    expect(artifact.payload.routes).toHaveLength(5);
    expect(evidence.resumed_route_ids).toEqual(["home", "deduplication"]);
    expect(evidence.route_results.map((route) => route.resumed)).toEqual([
      true,
      true,
      false,
      false,
      false,
    ]);
    // Package totals are this run's calls only.
    expect(evidence.generation_llm_calls).toBe(3);

    const { audit } = recordRun(evidence, recorder);
    expect(audit?.operations.STRUCTURED_CONTENT_GENERATION).toHaveLength(3);
    expect(storedRecordFiles()).toEqual([]);
  });

  it("regenerates a stored route whose record no longer verifies, and every route after it", async () => {
    const failing = deepSeek({ failRoute: "forecasting" });
    await expect(produce(failing.llm, new LlmRunRecorder("first"))).rejects.toThrow();
    const files = storedRecordFiles();
    const homeFile = files.find((file) => readFileSync(file, "utf8").includes('"route_id":"home"'));
    expect(homeFile).toBeDefined();
    const tampered = JSON.parse(readFileSync(homeFile as string, "utf8"));
    tampered.route.metadata.title = "Edited after acceptance";
    writeFileSync(homeFile as string, JSON.stringify(tampered));

    const healthy = deepSeek({});
    const { evidence } = await produce(healthy.llm, new LlmRunRecorder("second"));
    // The tampered record is refused, and the next route was accepted after a
    // different "home", so its record is stale too.
    expect(healthy.count("generation", "home")).toBe(1);
    expect(healthy.count("generation", "deduplication")).toBe(1);
    expect(evidence.resumed_route_ids).toEqual([]);
  });
});

/* ── 3. Judge re-ask ─────────────────────────────────────────────────────────── */

describe("SB-1 acceptance — run evidence validates for a run with a judge re-ask", () => {
  it("counts the validator's schema retry as a real call and the audit accepts it", async () => {
    const fake = deepSeek({ validationFaults: { home: [() => body("not json")] } });
    const recorder = new LlmRunRecorder(runIdFor(CLIENT, BUILD));
    const { evidence } = await produce(fake.llm, recorder);

    const home = evidence.route_results.find((route) => route.route_id === "home");
    // One generation call, two semantic calls: the judge was re-asked once.
    expect(home).toMatchObject({ generation_calls: 1, semantic_validation_calls: 2 });

    const { audit } = recordRun(evidence, recorder);
    expect(audit).not.toBeNull();
    expect(audit?.operations.CONTENT_VALIDATION).toHaveLength(
      evidence.route_results.reduce((sum, route) => sum + route.semantic_validation_calls, 0),
    );
  });
});

/* ── 4. Bounded disk use ─────────────────────────────────────────────────────── */

describe("SB-1 resume store — records do not accumulate", () => {
  it("deletes a record that is not reused at lookup, and sweeps expired records store-wide", async () => {
    const failing = deepSeek({ failRoute: "forecasting" });
    await expect(produce(failing.llm, new LlmRunRecorder("first"))).rejects.toThrow();
    const files = storedRecordFiles();
    expect(files).toHaveLength(2);

    const store = fileStructuredContentResumeStore(resumeRoot);
    const later = new Date(Date.now() + RESUME_TTL_MS + 60_000);
    const sealed = contract();
    const lookup = {
      contract_payload_digest: sealed.integrity.payload_digest,
      route_id: "home",
      path: "/",
      position: 0,
      prior_digest: "unused",
      requirements_digest: "unused",
    };
    // The chain digest differs, so the record is refused, and deleted.
    expect(store.load(lookup, new Date()).miss).toBe("prior_routes_changed");
    expect(storedRecordFiles()).toHaveLength(1);

    // A failed request that is never repeated is swept once it expires.
    const stale = new Date(Date.now() - RESUME_TTL_MS - 60_000);
    for (const file of storedRecordFiles()) utimesSync(file, stale, stale);
    expect(store.sweepExpired(later)).toBe(1);
    expect(storedRecordFiles()).toEqual([]);
    expect(readdirSync(resumeRoot)).toEqual([]);
  });

  it("sweeps expired records of other contracts when any package runs", async () => {
    const orphanDir = join(resumeRoot, "orphan-contract");
    rmSync(orphanDir, { recursive: true, force: true });
    mkdirSync(orphanDir, { recursive: true });
    const orphan = join(orphanDir, "route.json");
    writeFileSync(orphan, "{}");
    const stale = new Date(Date.now() - RESUME_TTL_MS - 60_000);
    utimesSync(orphan, stale, stale);

    await produce(deepSeek({}).llm, new LlmRunRecorder(runIdFor(CLIENT, BUILD)));
    expect(storedRecordFiles()).toEqual([]);
  });
});
