/* L9_META
 * layer: test
 * role: service_unit_test
 * status: active
 */

/**
 * Campaign 10 aeo-geo reconciliation (docs/campaign-10/CONTENT_INTELLIGENCE_SPEC.md):
 *
 *   - monthly FAQ optimization uses the route-owned content authority (the
 *     client's sealed PageContentContract);
 *   - no pressure to produce numerical claims or invented data;
 *   - no hardcoded `/faq` destination: the owning route's path;
 *   - an unobserved citation check is not a negative citation result.
 *
 * Two dissimilar clients (national B2B payroll advisory, local plumber). The
 * database, the LLM module calls, the answer-engine port and notifications
 * are fakes: no provider or LLM is called.
 */

import type {
  PageContentContractRoute,
  PageContentContractV1,
  VerifiedBusinessFact,
} from "@quantum-l9/bot-interop";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/core/logger.js", () => ({
  createModuleLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

/** Rows each table's select resolves to, and every insert made. */
const db = vi.hoisted(() => ({
  rows: {} as Record<string, Record<string, unknown>[]>,
  inserts: [] as Array<{ table: string; values: Record<string, unknown> }>,
  /** `eq(column, value)` filters of the select being built, by column name. */
  filters: {} as Record<string, unknown>,
  /** A table whose inserts are refused. */
  failInsertsInto: null as string | null,
}));
// `eq` keeps its real behaviour and also records the filter, so a fixture row
// that carries a `clientId` is returned only to a select that asked for it.
vi.mock("drizzle-orm", async (importOriginal) => {
  const actual = await importOriginal<typeof import("drizzle-orm")>();
  return {
    ...actual,
    eq: ((column: unknown, value: unknown) => {
      const name = (column as { name?: unknown } | null)?.name;
      if (typeof name === "string") db.filters[name] = value;
      return (actual.eq as (c: unknown, v: unknown) => unknown)(column, value);
    }) as typeof actual.eq,
  };
});
vi.mock("../../src/core/database/index.js", () => {
  const table = (name: string) =>
    new Proxy({ __table: name } as Record<string, unknown>, {
      get: (target, column) => (column === "__table" ? target.__table : { name: String(column) }),
    });
  const query = (name: string, filters: Record<string, unknown>): unknown =>
    new Proxy(() => undefined, {
      get(_target, prop) {
        if (prop === "then") {
          return (resolve: (v: unknown) => void) =>
            resolve(
              (db.rows[name] ?? []).filter(
                (row) => !("clientId" in row) || row.clientId === filters.clientId,
              ),
            );
        }
        return () => query(name, filters);
      },
    });
  const tables = new Map<string, unknown>();
  const schema = new Proxy(
    {},
    {
      get: (_t, name) => {
        const key = String(name);
        if (!tables.has(key)) tables.set(key, table(key));
        return tables.get(key);
      },
    },
  );
  // `from` runs before the `where` arguments are evaluated, so each select
  // starts with its own empty filter record.
  const from = (t: { __table: string }) => {
    db.filters = {};
    return query(t.__table, db.filters);
  };
  const connection = {
    select: () => ({ from }),
    selectDistinct: () => ({ from }),
    execute: async () => ({ rows: [] }),
    insert: (t: { __table: string }) => ({
      values: (values: Record<string, unknown>) => {
        if (db.failInsertsInto === t.__table) throw new Error("insert refused");
        db.inserts.push({ table: t.__table, values });
        return { returning: async () => [{ id: `${t.__table}-${db.inserts.length}` }] };
      },
    }),
  };
  return {
    schema,
    getDb: () => ({
      ...connection,
      // All or nothing, as the database does it.
      transaction: async <T>(work: (tx: typeof connection) => Promise<T>): Promise<T> => {
        const before = db.inserts.length;
        try {
          return await work(connection);
        } catch (error) {
          db.inserts.length = before;
          throw error;
        }
      },
    }),
  };
});

const llm = vi.hoisted(() => ({
  generateText: vi.fn(async (..._args: unknown[]) => "[]"),
  extractJson: vi.fn(async (..._args: unknown[]) => ({ queries: [] })),
}));
vi.mock("../../src/llm/module-calls.js", () => llm);

const alerts = vi.hoisted(() => ({ sent: [] as Array<Record<string, unknown>> }));
vi.mock("../../src/services/notifications.js", () => ({
  getNotificationService: () => ({
    sendAlert: async (alert: Record<string, unknown>) => {
      alerts.sent.push(alert);
    },
  }),
}));

const engine = vi.hoisted(() => ({
  configured: true,
  observe: vi.fn(async (_query: string) => ({ content: "", citations: [] as string[] })),
}));
vi.mock("../../src/modules/aeo-geo/answer-engine-port.js", () => ({
  getAnswerEnginePort: () => ({ isConfigured: () => engine.configured, observe: engine.observe }),
}));

import {
  acceptFaqDrafts,
  assignQueriesToRoutes,
  FAQ_OPTIMIZATION_SYSTEM_PROMPT,
  faqDestination,
} from "../../src/modules/aeo-geo/faq-ownership.js";
import { proposedFaqText } from "../../src/modules/aeo-geo/faq-proposal.js";
import { runCitationCheck, runFaqOptimization } from "../../src/modules/aeo-geo/index.js";

/* ── Fixtures ─────────────────────────────────────────────────────────────── */

const fact = (id: string, key: string, value: string): VerifiedBusinessFact => ({
  fact_id: id,
  key,
  value,
  verified: true,
  source_refs: ["spec"],
});

function contractRoute(
  routeId: string,
  primaryQuery: string,
  facts: VerifiedBusinessFact[],
  options: { faq?: boolean; questions?: string[]; topics?: string[] } = {},
): PageContentContractRoute {
  return {
    route_id: routeId,
    path: routeId === "home" ? "/" : `/${routeId}`,
    purpose: `explain ${routeId}`,
    search_context: {
      primary_intent: "commercial",
      secondary_intents: [],
      primary_query: primaryQuery,
      supporting_queries: [],
      topics: options.topics ?? [],
      entities: [],
    },
    metadata_requirements: { title: [], description: [] },
    business_facts: facts,
    sections: [
      {
        section_id: "story",
        component_class: "prose",
        objective: "explain",
        slots: ["service_overview"],
        content_requirements: { requirement_ids: [], topics: [], entities: [], questions: [] },
        allowed_fact_ids: [],
        proof_requirements: [],
        acceptance_tests: [],
      },
      ...(options.faq === false
        ? []
        : [
            {
              section_id: "faq",
              component_class: "faq",
              objective: "answer",
              slots: ["faq" as const],
              content_requirements: {
                requirement_ids: [],
                topics: [],
                entities: [],
                questions: options.questions ?? [],
              },
              allowed_fact_ids: [],
              proof_requirements: [],
              acceptance_tests: [],
            },
          ]),
    ],
    internal_link_requirements: [],
    forbidden_claims: [],
    acceptance_tests: [],
  };
}

const plan = (routes: PageContentContractRoute[]) =>
  ({ routes }) as unknown as PageContentContractV1;

const PAYROLL_FACTS = [
  fact("p-name", "company_name", "Northbeam Payroll Advisory"),
  fact("p-states", "states_served", "all 50 states"),
];
const PAYROLL_PLAN = plan([
  contractRoute("home", "payroll compliance advisory", PAYROLL_FACTS, { faq: false }),
  contractRoute("multi-state-payroll", "multi-state payroll compliance", PAYROLL_FACTS, {
    questions: ["Which state do we withhold for when staff work remotely?"],
  }),
  contractRoute("garnishment-processing", "wage garnishment processing", PAYROLL_FACTS, {
    topics: ["child support orders"],
  }),
]);

const PLUMBER_FACTS = [
  fact("l-name", "company_name", "Cedar Hollow Plumbing"),
  fact("l-area", "service_area", "Cedar Hollow and Millbrook"),
];
const PLUMBER_PLAN = plan([
  contractRoute("home", "plumber cedar hollow", PLUMBER_FACTS),
  contractRoute("water-heaters", "water heater replacement", PLUMBER_FACTS),
  contractRoute("drain-cleaning", "drain cleaning", PLUMBER_FACTS),
]);

const job = (data: Record<string, unknown>) => ({ data }) as never;

/** One stored citation check, as the database returns it. */
const check = (query: string, cited: boolean, checkedAt = "2026-12-20T09:00:00.000Z") => ({
  id: `check-${query}`,
  query,
  cited,
  checkedAt: new Date(checkedAt),
});

beforeEach(() => {
  db.rows = {};
  db.inserts = [];
  db.filters = {};
  db.failInsertsInto = null;
  alerts.sent = [];
  engine.configured = true;
  engine.observe.mockReset();
  llm.generateText.mockReset();
  llm.generateText.mockResolvedValue("[]");
  vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void) => {
    fn();
    return 0;
  }) as never);
});
afterEach(() => {
  vi.restoreAllMocks();
});

/* ── Route ownership instead of a hardcoded /faq ───────────────────────────── */

describe("FAQ destination comes from route ownership in the content plan", () => {
  it("assigns each query to the route that owns its information need (B2B)", () => {
    const { assignments, unowned } = assignQueriesToRoutes(PAYROLL_PLAN, [
      "multi-state payroll compliance for remote staff",
      "how are child support garnishment orders processed",
      "best accounting software",
    ]);
    expect(assignments.map((a) => [a.route.route_id, a.queries])).toEqual([
      ["multi-state-payroll", ["multi-state payroll compliance for remote staff"]],
      ["garnishment-processing", ["how are child support garnishment orders processed"]],
    ]);
    expect(unowned).toEqual(["best accounting software"]);
  });

  it("never assigns a query to a route without an FAQ section", () => {
    const { assignments } = assignQueriesToRoutes(PAYROLL_PLAN, ["payroll compliance advisory"]);
    expect(assignments.map((a) => a.route.route_id)).not.toContain("home");
  });

  it("points the FAQ at the owning route's path (local service)", () => {
    const { assignments } = assignQueriesToRoutes(PLUMBER_PLAN, ["water heater replacement cost"]);
    const owner = assignments[0]?.route as PageContentContractRoute;
    expect(faqDestination("www.cedarhollowplumbing.example", owner)).toBe(
      "https://www.cedarhollowplumbing.example/water-heaters",
    );
  });

  it("writes and stores FAQs on the owning route, never at /faq", async () => {
    db.rows.buildIntelligenceArtifacts = [{ payload: PLUMBER_PLAN }];
    db.rows.aeoCitations = [
      check("how long does water heater replacement take", false),
      check("drain cleaning", true),
    ];
    llm.generateText.mockResolvedValue(
      JSON.stringify([
        {
          question: "How long does a water heater replacement take?",
          answer:
            "Cedar Hollow Plumbing drains the old tank, fits the new one and tests every connection in the same visit for homes in Cedar Hollow and Millbrook.",
        },
      ]),
    );
    const outcome = await runFaqOptimization(
      job({ clientId: "c-1", clientDomain: "cedarhollowplumbing.example" }),
    );
    expect(outcome).toMatchObject({
      status: "optimized",
      routes: [
        {
          route_id: "water-heaters",
          page_url: "https://cedarhollowplumbing.example/water-heaters",
          accepted: 1,
        },
      ],
    });
    const stored = db.inserts.filter((insert) => insert.table === "faqOptimizations");
    expect(stored.map((insert) => insert.values.pageUrl)).toEqual([
      "https://cedarhollowplumbing.example/water-heaters",
    ]);
    expect(JSON.stringify(db.inserts)).not.toContain("/faq/");
  });

  it("finds the plan under Website-Bot's client id, not SEO-Bot's database uuid", async () => {
    const DB_UUID = "5b0c2f0e-7a51-4d3c-9c1e-2f6a8d9b4e10";
    const CANONICAL = "cedar-hollow-plumbing";
    // Artifacts are stored under the client_id Website-Bot sealed them with.
    db.rows.buildIntelligenceArtifacts = [{ clientId: CANONICAL, payload: PLUMBER_PLAN }];
    db.rows.aeoCitations = [check("how long does water heater replacement take", false)];
    llm.generateText.mockResolvedValue(
      JSON.stringify([
        {
          question: "How long does a water heater replacement take?",
          answer:
            "Cedar Hollow Plumbing drains the old tank, fits the new one and tests every connection in the same visit for homes in Cedar Hollow and Millbrook.",
        },
      ]),
    );
    const outcome = await runFaqOptimization(
      job({
        clientId: DB_UUID,
        clientDomain: "cedarhollowplumbing.example",
        clientConfig: { canonicalClientId: CANONICAL },
      }),
    );
    expect(outcome).toMatchObject({
      status: "optimized",
      routes: [{ route_id: "water-heaters", accepted: 1 }],
    });
    // Everything SEO-Bot writes stays keyed by its own database id.
    const stored = db.inserts.filter((insert) => insert.table === "faqOptimizations");
    expect(stored).toHaveLength(1);
    expect(stored[0]?.values.clientId).toBe(DB_UUID);
  });

  it("falls back to the database id for a client registered without a canonical id", async () => {
    const DB_UUID = "5b0c2f0e-7a51-4d3c-9c1e-2f6a8d9b4e10";
    db.rows.buildIntelligenceArtifacts = [{ clientId: DB_UUID, payload: PLUMBER_PLAN }];
    db.rows.aeoCitations = [check("unrelated question nobody owns", false)];
    const outcome = await runFaqOptimization(
      job({ clientId: DB_UUID, clientDomain: "cedarhollowplumbing.example", clientConfig: {} }),
    );
    expect(outcome.status).toBe("nothing_owned");
  });

  it("does not find a plan stored under another id", async () => {
    db.rows.buildIntelligenceArtifacts = [{ clientId: "someone-else", payload: PLUMBER_PLAN }];
    const outcome = await runFaqOptimization(
      job({
        clientId: "5b0c2f0e-7a51-4d3c-9c1e-2f6a8d9b4e10",
        clientDomain: "cedarhollowplumbing.example",
        clientConfig: { canonicalClientId: "cedar-hollow-plumbing" },
      }),
    );
    expect(outcome).toEqual({ status: "no_content_plan" });
  });

  it("does nothing (and calls no LLM) without a content plan", async () => {
    db.rows.aeoCitations = [check("water heater replacement", false)];
    const outcome = await runFaqOptimization(job({ clientId: "c-1", clientDomain: "a.example" }));
    expect(outcome).toEqual({ status: "no_content_plan" });
    expect(llm.generateText).not.toHaveBeenCalled();
    expect(db.inserts).toEqual([]);
  });
});

/* ── No pressure to invent numbers or data ─────────────────────────────────── */

describe("FAQ optimization never asks for invented numbers", () => {
  it("the prompt forbids invented data and sets no statistic target", async () => {
    expect(FAQ_OPTIMIZATION_SYSTEM_PROMPT).not.toMatch(
      /STATISTICAL DENSITY|data points|19\+|5\.4x/i,
    );
    expect(FAQ_OPTIMIZATION_SYSTEM_PROMPT).toMatch(/Use ONLY the verified facts/);
    expect(FAQ_OPTIMIZATION_SYSTEM_PROMPT).toMatch(/Never invent statistics, numbers/);

    db.rows.buildIntelligenceArtifacts = [{ payload: PAYROLL_PLAN }];
    db.rows.aeoCitations = [check("multi-state payroll compliance", false)];
    await runFaqOptimization(job({ clientId: "c-1", clientDomain: "northbeam.example" }));
    const [, system, user] = llm.generateText.mock.calls[0] as [string, string, string];
    expect(system).toBe(FAQ_OPTIMIZATION_SYSTEM_PROMPT);
    // The writer sees the owning route's verified facts.
    expect(user).toContain("Northbeam Payroll Advisory");
    expect(user).toContain('"path": "/multi-state-payroll"');
  });

  it("drops an answer with a number no verified fact states, keeps a grounded one", () => {
    const { accepted, rejected } = acceptFaqDrafts(
      [
        {
          question: "How many states do you cover?",
          answer:
            "Northbeam Payroll Advisory registers and files payroll taxes for employers in all 50 states from one remote team.",
        },
        {
          question: "How fast is onboarding?",
          answer:
            "Most employers are fully onboarded within 14 days and see 37% fewer payroll notices in the first quarter.",
        },
        { question: "Do you file W-2s?", answer: "Yes." },
      ],
      contractRoute("multi-state-payroll", "multi-state payroll", PAYROLL_FACTS),
    );
    expect(accepted.map((faq) => faq.question)).toEqual(["How many states do you cover?"]);
    expect(rejected).toEqual([
      {
        question: "How fast is onboarding?",
        reason: "states 14, 37, which no verified fact states",
      },
      { question: "Do you file W-2s?", reason: "answer under 12 words" },
    ]);
  });
});

/* ── From an un-cited question to a proposal ───────────────────────────────── */

describe("an un-cited question becomes one proposal for the page that owns it", () => {
  const CEDAR = { clientId: "c-1", clientDomain: "cedarhollowplumbing.example" };
  const QUESTION = "how long does water heater replacement take";
  const PAGE = "https://cedarhollowplumbing.example/water-heaters";
  const DRAFT = {
    question: "How long does a water heater replacement take?",
    answer:
      "Cedar Hollow Plumbing drains the old tank, fits the new one and tests every connection in the same visit for homes in Cedar Hollow and Millbrook.",
  };
  const actions = () =>
    db.inserts.filter((insert) => insert.table === "actionLog").map((insert) => insert.values);
  const run = () => runFaqOptimization(job(CEDAR));

  beforeEach(() => {
    db.rows.buildIntelligenceArtifacts = [{ payload: PLUMBER_PLAN }];
    db.rows.aeoCitations = [check(QUESTION, false)];
    llm.generateText.mockResolvedValue(JSON.stringify([DRAFT]));
  });

  it("records it for the operator, with the exact text, its evidence and its metric", async () => {
    const outcome = await run();
    expect(actions()).toEqual([
      expect.objectContaining({
        clientId: "c-1",
        module: "aeo-geo",
        action: "faq_content_add",
        status: "pending_approval",
        metadata: {
          proposalOnly: true,
          clientUrl: PAGE,
          routeId: "water-heaters",
          proposedValue: `Q: ${DRAFT.question}\nA: ${DRAFT.answer}`,
          measurement: { metric: "aeo_citation_rate", platform: "perplexity" },
          observations: [
            { id: `check-${QUESTION}`, query: QUESTION, observedAt: "2026-12-20T09:00:00.000Z" },
          ],
        },
      }),
    ]);
    expect(outcome).toMatchObject({ routes: [{ proposal_id: "actionLog-2" }] });
    // Nothing claims the site changed.
    expect(alerts.sent).toHaveLength(1);
    expect(String(alerts.sent[0]?.message)).toContain("waits for your approval");
  });

  it("proposes nothing for a question the engine has cited since", async () => {
    db.rows.aeoCitations = [
      check(QUESTION, true, "2026-12-20T09:00:00.000Z"),
      check(QUESTION, false, "2026-12-13T09:00:00.000Z"),
    ];
    expect(await run()).toEqual({ status: "nothing_owned", unowned: [] });
    expect(llm.generateText).not.toHaveBeenCalled();
  });

  it("writes and buys nothing while the page has an open proposal", async () => {
    db.rows.actionLog = [{ clientId: "c-1", metadata: { clientUrl: `${PAGE}/` } }];
    expect(await run()).toMatchObject({
      routes: [{ route_id: "water-heaters", proposal_id: null, already_proposed: true }],
    });
    expect(llm.generateText).not.toHaveBeenCalled();
    expect(db.inserts).toEqual([]);
    expect(alerts.sent).toEqual([]);
  });

  it("is not held back by another client's open proposal", async () => {
    db.rows.actionLog = [{ clientId: "c-2", metadata: { clientUrl: PAGE } }];
    await run();
    expect(actions()).toHaveLength(1);
  });

  it("keeps no drafts when the proposal could not be stored", async () => {
    db.failInsertsInto = "actionLog";
    await expect(run()).rejects.toThrow("insert refused");
    expect(db.inserts).toEqual([]);
    expect(alerts.sent).toEqual([]);
  });

  it("proposes nothing when no draft survives the build's own claim rules", async () => {
    llm.generateText.mockResolvedValue(
      JSON.stringify([
        {
          question: "Are you licensed to replace a water heater?",
          answer:
            "Yes, Cedar Hollow Plumbing is fully licensed and insured, and every water heater replacement we do comes with a lifetime warranty.",
        },
      ]),
    );
    expect(await run()).toMatchObject({
      routes: [{ accepted: 0, rejected: 1, proposal_id: null }],
    });
    expect(db.inserts).toEqual([]);
  });

  it("drops an answer that makes a claim the page's plan forbids", () => {
    const route = {
      ...contractRoute("water-heaters", "water heater replacement", PLUMBER_FACTS),
      forbidden_claims: ["same visit"],
    };
    expect(acceptFaqDrafts([DRAFT], route)).toEqual({
      accepted: [],
      rejected: [{ question: DRAFT.question, reason: 'makes the forbidden claim "same visit"' }],
    });
  });

  it("proposes whole answers only, as many as the contract carries", () => {
    const long = (n: number) => ({
      question: `Question ${n}?`,
      answer: "word ".repeat(380).trim(),
    });
    const { text, included } = proposedFaqText([long(1), long(2), long(3)]);
    expect(included.map((faq) => faq.question)).toEqual(["Question 1?", "Question 2?"]);
    expect(text.length).toBeLessThanOrEqual(4_000);
    expect(text.endsWith("word")).toBe(true);
  });
});

/* ── Unobserved is not a negative citation result ──────────────────────────── */

const NORTHBEAM = { clientId: "c-1", clientDomain: "northbeam.example" };
const stored = (table: string) =>
  db.inserts.filter((insert) => insert.table === table).map((insert) => insert.values);
const runCheck = (data: Record<string, unknown>) => runCitationCheck(job(data));

describe("citation checks distinguish unobserved from not cited", () => {
  const clientConfig = { aeoQueries: ["q one?", "q two?", "q three?"] };

  it("an engine that cannot be observed stores no 'not cited' rows and raises no alert", async () => {
    engine.observe.mockRejectedValue(new Error("upstream 503"));
    const outcome = await runCheck({ ...NORTHBEAM, clientConfig });
    expect(outcome).toEqual({
      status: "checked",
      totalChecked: 0,
      citedCount: 0,
      unobservedCount: 3,
    });
    expect(stored("aeoCitations")).toEqual([]);
    expect(alerts.sent).toEqual([]);
    // The blind run is visible as a failure, with its reason.
    expect(stored("jobExecutions")).toEqual([
      expect.objectContaining({ status: "failed", error: "nothing observed: upstream 503" }),
    ]);
  });

  it("observed negatives are stored and do raise the zero-citation alert", async () => {
    engine.observe.mockResolvedValue({ content: "answer", citations: ["https://rival.example/a"] });
    const outcome = await runCheck({ ...NORTHBEAM, clientConfig });
    expect(outcome).toEqual({
      status: "checked",
      totalChecked: 3,
      citedCount: 0,
      unobservedCount: 0,
    });
    expect(stored("aeoCitations").map((row) => row.cited)).toEqual([false, false, false]);
    expect(alerts.sent).toHaveLength(1);
  });

  it("a cited result is observed and positive", async () => {
    engine.observe.mockResolvedValue({
      content: "answer",
      citations: ["https://www.northbeam.example/multi-state-payroll"],
    });
    const outcome = await runCheck({
      clientId: "c-1",
      clientDomain: "www.northbeam.example",
      clientConfig: { aeoQueries: ["q?"] },
    });
    expect(outcome).toEqual({
      status: "checked",
      totalChecked: 1,
      citedCount: 1,
      unobservedCount: 0,
    });
  });

  it("losing the evidence row does not fail a run whose answers are already paid for", async () => {
    engine.observe.mockResolvedValue({ content: "answer", citations: [] });
    db.failInsertsInto = "jobExecutions";
    await expect(runCheck({ ...NORTHBEAM, clientConfig })).resolves.toMatchObject({
      totalChecked: 3,
    });
    expect(stored("aeoCitations")).toHaveLength(3);
  });
});

/* ── What a check asks, whom it credits, and what it keeps ─────────────────── */

describe("a citation check asks a fixed set and credits only declared parties", () => {
  it("asks the content plan's own questions, with no LLM call, the same ones each run", async () => {
    engine.observe.mockResolvedValue({ content: "answer", citations: [] });
    db.rows.buildIntelligenceArtifacts = [{ payload: PAYROLL_PLAN, payloadDigest: "sha256:plan" }];
    await runCheck({ ...NORTHBEAM, clientConfig: {} });
    const first = engine.observe.mock.calls.map(([query]) => query);
    engine.observe.mockClear();
    await runCheck({ ...NORTHBEAM, clientConfig: {} });
    expect(first.length).toBeGreaterThan(0);
    expect(engine.observe.mock.calls.map(([query]) => query)).toEqual(first);
    expect(llm.extractJson).not.toHaveBeenCalled();
    expect(llm.generateText).not.toHaveBeenCalled();
    const [one, two] = stored("jobExecutions").map(
      (row) => row.metadata as { contentPlan: string; querySet: Record<string, unknown> },
    );
    expect(one).toMatchObject({
      contentPlan: "sha256:plan",
      querySet: { basis: "content_plan", provenance: "inferred" },
    });
    expect(two?.querySet.digest).toBe(one?.querySet.digest);
  });

  it("asks nothing when there is nothing to ask, or no host to credit", async () => {
    expect(await runCheck({ ...NORTHBEAM, clientConfig: {} })).toEqual({
      status: "skipped",
      reason: "no_queries",
    });
    expect(
      await runCheck({
        clientId: "c-1",
        clientDomain: "localhost",
        clientConfig: { aeoQueries: ["q"] },
      }),
    ).toEqual({ status: "skipped", reason: "no_client_host" });
    expect(engine.observe).not.toHaveBeenCalled();
  });

  it("stores a rival's host only when this client was seen ranking against it", async () => {
    db.rows.competitorSnapshots = [
      { clientId: "c-1", domain: "www.rival.example" },
      { clientId: "c-2", domain: "someone-elses-rival.example" },
    ];
    const cite = (url: string) => ({ content: "answer", citations: [url] });
    engine.observe
      .mockResolvedValueOnce(cite("https://rival.example/pricing"))
      .mockResolvedValueOnce(cite("https://someone-elses-rival.example/"))
      .mockResolvedValueOnce(cite("https://www.yelp.com/biz/northbeam"));
    await runCheck({ ...NORTHBEAM, clientConfig: { aeoQueries: ["a?", "b?", "c?"] } });
    expect(stored("aeoCitations").map((row) => row.competitorCited)).toEqual([
      "rival.example",
      null,
      null,
    ]);
  });

  it("reads another client's content plan for nobody", async () => {
    db.rows.buildIntelligenceArtifacts = [{ clientId: "c-2", payload: PAYROLL_PLAN }];
    expect(await runCheck({ ...NORTHBEAM, clientConfig: {} })).toEqual({
      status: "skipped",
      reason: "no_queries",
    });
  });

  it("keeps the model, the reported cost and every source with the run", async () => {
    engine.observe.mockResolvedValue({
      content: "answer",
      citations: ["https://northbeam.example/a", "https://www.reddit.com/r/payroll"],
      model: "engine-model",
      costUsd: 0.004,
    } as never);
    await runCheck({ ...NORTHBEAM, clientConfig: { aeoQueries: ["a?", "b?"] } });
    const [row] = stored("jobExecutions");
    expect(row).toMatchObject({ jobName: "aeo:check-citations:evidence", clientId: "c-1" });
    expect(row?.metadata).toMatchObject({
      surface: "api",
      site: "northbeam.example",
      reportedCostUsd: 0.008,
      querySet: { basis: "declared", provenance: "declared" },
      results: [
        {
          query: "a?",
          cited: true,
          model: "engine-model",
          sources: [{ kind: "client" }, { host: "reddit.com", kind: "non_competitor" }],
        },
        { query: "b?" },
      ],
    });
  });
});
