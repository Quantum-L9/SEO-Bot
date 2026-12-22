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
  return {
    schema,
    getDb: () => ({
      select: () => ({
        // `from` runs before the `where` arguments are evaluated, so each
        // select starts with its own empty filter record.
        from: (t: { __table: string }) => {
          db.filters = {};
          return query(t.__table, db.filters);
        },
      }),
      insert: (t: { __table: string }) => ({
        values: async (values: Record<string, unknown>) => {
          db.inserts.push({ table: t.__table, values });
        },
      }),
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

beforeEach(() => {
  db.rows = {};
  db.inserts = [];
  db.filters = {};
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
      { query: "how long does water heater replacement take", cited: false },
      { query: "drain cleaning", cited: true },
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
    db.rows.aeoCitations = [
      { query: "how long does water heater replacement take", cited: false },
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
    db.rows.aeoCitations = [{ query: "unrelated question nobody owns", cited: false }];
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
    db.rows.aeoCitations = [{ query: "water heater replacement", cited: false }];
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
    db.rows.aeoCitations = [{ query: "multi-state payroll compliance", cited: false }];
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
      PAYROLL_FACTS,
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

/* ── Unobserved is not a negative citation result ──────────────────────────── */

describe("citation checks distinguish unobserved from not cited", () => {
  const queries = ["q one?", "q two?", "q three?"];

  it("an engine that cannot be observed stores no 'not cited' rows and raises no alert", async () => {
    engine.observe.mockRejectedValue(new Error("upstream 503"));
    const outcome = await runCitationCheck(
      job({
        clientId: "c-1",
        clientDomain: "northbeam.example",
        clientConfig: { aeoQueries: queries },
      }),
    );
    expect(outcome).toEqual({
      status: "checked",
      totalChecked: 0,
      citedCount: 0,
      unobservedCount: 3,
    });
    expect(db.inserts).toEqual([]);
    expect(alerts.sent).toEqual([]);
  });

  it("observed negatives are stored and do raise the zero-citation alert", async () => {
    engine.observe.mockResolvedValue({ content: "answer", citations: ["https://rival.example/a"] });
    const outcome = await runCitationCheck(
      job({
        clientId: "c-1",
        clientDomain: "northbeam.example",
        clientConfig: { aeoQueries: queries },
      }),
    );
    expect(outcome).toEqual({
      status: "checked",
      totalChecked: 3,
      citedCount: 0,
      unobservedCount: 0,
    });
    expect(db.inserts.map((insert) => insert.values.cited)).toEqual([false, false, false]);
    expect(alerts.sent).toHaveLength(1);
  });

  it("a cited result is observed and positive", async () => {
    engine.observe.mockResolvedValue({
      content: "answer",
      citations: ["https://www.northbeam.example/multi-state-payroll"],
    });
    const outcome = await runCitationCheck(
      job({
        clientId: "c-1",
        clientDomain: "www.northbeam.example",
        clientConfig: { aeoQueries: ["q?"] },
      }),
    );
    expect(outcome).toEqual({
      status: "checked",
      totalChecked: 1,
      citedCount: 1,
      unobservedCount: 0,
    });
  });
});
