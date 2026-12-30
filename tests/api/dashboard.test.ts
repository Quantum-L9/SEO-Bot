import formBody from "@fastify/formbody";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// dashboard.ts pulls in db + logger at import. The escapeHtml unit tests need
// only inert stubs; the render-call-site (GAP-008) tests drive real routes with
// a queued-result db mock (see `dbResults` below).
const dbResults = vi.hoisted(() => ({
  queue: [] as unknown[],
  updates: [] as Record<string, unknown>[],
  /** Rows the next update matches; none stands for a row that is no longer pending. */
  updated: [{ id: "row" }] as unknown[],
}));

vi.mock("../../src/core/database/index.js", async (importOriginal) => {
  const { schema } = await importOriginal<typeof import("../../src/core/database/index.js")>();
  // A chainable, thenable query builder. Every `db.select(...)` dequeues the next
  // result; the handler awaits each query fully before the next, so FIFO order
  // matches the route's query sequence.
  // Real Promise with query-builder methods attached — a genuine thenable
  // without defining a `then` property (noThenProperty).
  const makeBuilder = (result: unknown) => {
    const p = Promise.resolve(result) as Promise<unknown> & Record<string, () => unknown>;
    for (const m of ["from", "where", "orderBy", "limit", "innerJoin", "leftJoin"]) {
      p[m] = () => p;
    }
    return p;
  };
  const db = {
    select: () => makeBuilder(dbResults.queue.shift() ?? []),
    update: () => ({
      set: (values: Record<string, unknown>) => {
        dbResults.updates.push(values);
        return { where: () => ({ returning: async () => dbResults.updated }) };
      },
    }),
  };
  return { getDb: () => db, schema };
});
const spend = vi.hoisted(() => ({ day: 0 as number | null }));
vi.mock("../../src/build-intelligence/spend-ledger.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/build-intelligence/spend-ledger.js")>()),
  countedSpend: () => {
    if (spend.day === null) throw new Error("Direct spend ledger is unreadable");
    return { dayUsd: spend.day, monthUsd: 4.5 };
  },
}));
vi.mock("../../src/services/notifications.js", () => ({
  alertChannels: () => [],
  NO_ALERT_CHANNEL: "set SMTP_PASSWORD and OPERATOR_EMAIL",
}));
vi.mock("../../src/core/logger.js", () => ({
  createModuleLogger: () => ({ info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }),
}));

// The intelligence page (contract C4) reads through the reporting gateway rather
// than off the tables, so the gateway is what these tests stub. Keyed by view
// name because the page issues four queries and each panel is asserted apart.
const reporting = vi.hoisted(() => ({
  rowsByView: new Map<string, Record<string, unknown>[]>(),
  failingViews: new Set<string>(),
  requests: [] as { view: string; audience: string }[],
  refreshRows: [] as { viewName: string; ageSeconds: number; status: string }[],
  refreshThrows: false,
}));

vi.mock("../../src/reporting/query-gateway.js", () => ({
  executeReportingQuery: async (request: { view: string }, actor: { audience: string }) => {
    reporting.requests.push({ view: request.view, audience: actor.audience });
    if (reporting.failingViews.has(request.view)) {
      throw new Error(`relation "${request.view}" does not exist`);
    }
    return { rows: reporting.rowsByView.get(request.view) ?? [], rowCount: 0 };
  },
}));

vi.mock("../../src/reporting/refresh.js", () => ({
  getRefreshStatus: async () => {
    if (reporting.refreshThrows) throw new Error("refresh log unreadable");
    return reporting.refreshRows;
  },
}));

import { escapeHtml, registerDashboard } from "../../src/api/dashboard.js";

describe("escapeHtml", () => {
  it("neutralizes a script/img injection payload", () => {
    expect(escapeHtml('<img src=x onerror="alert(1)">')).toBe(
      "&lt;img src=x onerror=&quot;alert(1)&quot;&gt;",
    );
  });

  it("escapes all five HTML-significant characters", () => {
    expect(escapeHtml(`&<>"'`)).toBe("&amp;&lt;&gt;&quot;&#39;");
  });

  it("renders null/undefined as an empty string and passes numbers through", () => {
    expect(escapeHtml(null)).toBe("");
    expect(escapeHtml(undefined)).toBe("");
    expect(escapeHtml(42)).toBe("42");
  });
});

// ── GAP-008: stored-XSS protection at the actual render call sites ─────────────
// The helper is safe, but a call site can bypass it. The audit found exactly one:
// renderClientDetail passes the DB-controlled `client.name` as the <title>, which
// baseLayout interpolated unescaped. These tests render real routes with hostile
// DB values and assert no raw injection survives — including in the title.
describe("dashboard render call sites escape hostile DB values (GAP-008)", () => {
  const XSS = "<script>alert(1)</script>";
  let app: FastifyInstance;

  beforeEach(async () => {
    dbResults.queue = [];
    app = Fastify();
    await registerDashboard(app);
    await app.ready();
  });
  afterEach(async () => {
    await app.close();
  });

  it("shows what visitors did per page and which links were seen, hostile text escaped", async () => {
    const day = (measuredOn: string, over = {}) => ({
      pagePath: `/roofing${XSS}`,
      measuredOn,
      period: measuredOn,
      computedAt: new Date(),
      totalPageviews: 10,
      sessions: 10,
      exits: 8,
      exitsAfterAction: 3,
      ctaClicks: 2,
      formAttempts: 1,
      exitRate: 0.8,
      bounceRate: null,
      avgTimeOnPage: null,
      avgScrollDepth: null,
      landings: [],
      ...over,
    });
    dbResults.queue = [
      [{ id: "c1", name: "Acme", domain: "acme.example", industry: "roofing" }],
      [], // rankings
      [], // actions
      [day("2026-12-18"), day("2026-12-19")],
      [], // coverage
      [
        {
          site: XSS,
          page: "https://x.example/",
          targetPage: "/roofing",
          status: "outreach_queued",
          state: "live",
          evidence: { rel: ["nofollow"] },
          firstSeen: new Date("2026-12-01"),
          lastSeen: new Date("2026-12-15"),
          checkedAt: new Date("2026-12-15"),
          draftedAt: null,
        },
      ],
    ];
    const { body } = await app.inject({ method: "GET", url: "/dashboard/c1" });
    expect(body).not.toContain(XSS);
    // One page on two days is one row, and 6 of 20 visits left after acting.
    expect(body.match(/\/roofing&lt;script/g)).toHaveLength(1);
    expect(body).toContain("<td>50%</td>");
    expect(body).toContain("nofollow");
    expect(body).toContain("1 outreach draft(s) prepared; SEO-Bot sends none");
  });

  it("escapes a hostile client name in the document <title> (the audited bypass)", async () => {
    // /dashboard/:id sequence: client, rankings, actions, engagement.
    dbResults.queue = [
      [
        {
          id: "c1",
          name: XSS,
          domain: "evil.com",
          industry: "roofing",
          city: "Austin",
          state: "TX",
        },
      ],
      [], // rankings
      [], // actions
      [], // engagement
    ];

    const res = await app.inject({ method: "GET", url: "/dashboard/c1" });
    expect(res.statusCode).toBe(200);
    const html = res.body;

    // The raw payload must appear NOWHERE (title, heading, or subhead).
    expect(html).not.toContain("<script>alert(1)</script>");
    // The escaped form must be present in the <title> — proving the fix, not just
    // absence of the payload elsewhere.
    expect(html).toMatch(
      /<title>[^<]*&lt;script&gt;alert\(1\)&lt;\/script&gt;[^<]*\| L9 SEO Bot<\/title>/,
    );
  });

  it("escapes hostile values in the portfolio table", async () => {
    // /dashboard sequence: clients, pendingCount, todaySpend, then per-client
    // (vitals, avgRanking, clientPending).
    dbResults.queue = [
      [{ id: "c1", name: XSS, domain: '"><img src=x onerror=alert(1)>', industry: XSS }],
      [{ count: 0 }],
      [{ total: 0 }],
      [], // latestVital
      [{ avgPos: null }],
      [{ count: 0 }],
    ];

    const res = await app.inject({ method: "GET", url: "/dashboard" });
    expect(res.statusCode).toBe(200);
    expect(res.body).not.toContain("<script>alert(1)</script>");
    expect(res.body).not.toContain("<img src=x onerror=alert(1)>");
  });

  it("counts every paid call of today, not the AI calls alone, and says who hears alerts", async () => {
    dbResults.queue = [[], [{ count: 0 }], [{ total: 0.11 }]];
    spend.day = 0.9966;
    const { body } = await app.inject({ method: "GET", url: "/dashboard" });
    expect(body).toContain('<div class="metric">$1.00</div>');
    expect(body).toContain("This month: $4.50. AI calls alone, today: $0.11.");
    expect(body).toContain("Alerts and the weekly e-mail reach nobody: set SMTP_PASSWORD");
  });

  it("calls today's spending unknown, not zero, when the ledger cannot be read", async () => {
    dbResults.queue = [[], [{ count: 0 }], [{ total: 0 }]];
    spend.day = null;
    const { body } = await app.inject({ method: "GET", url: "/dashboard" });
    expect(body).toContain('<div class="metric">unknown</div>');
  });

  it("lists a client without search terms as not looked up", async () => {
    const client = (id: string, targetKeywords: unknown[]) => ({
      id,
      name: id,
      domain: `${id}.example`,
      industry: "consulting",
      config: { targetKeywords },
    });
    for (const [terms, shown] of [
      [[], true],
      [[{ keyword: "crm consulting" }], false],
    ] as const) {
      dbResults.queue = [[client("c1", [...terms])], [{ count: 0 }], [{ total: 0 }]];
      const { body } = await app.inject({ method: "GET", url: "/dashboard" });
      expect(body.includes("not looked up: no search terms")).toBe(shown);
    }
  });

  it("escapes hostile action + option values on the approvals page", async () => {
    // /dashboard/approvals sequence: pending list, then per-action client lookup.
    dbResults.queue = [
      [
        {
          id: "a1",
          clientId: "c1",
          action: XSS,
          description: XSS,
          rationale: XSS,
          triggeredBy: XSS,
          module: "serp",
          riskLevel: "critical",
          reversible: false,
          aiRecommendation: XSS,
          aiConfidence: 0.9,
          options: [{ id: "a", label: XSS, description: XSS, recommended: true, confidence: 0.8 }],
        },
      ],
      [{ name: XSS, domain: XSS }], // client enrichment for a1
    ];

    const res = await app.inject({ method: "GET", url: "/dashboard/approvals" });
    expect(res.statusCode).toBe(200);
    expect(res.body).not.toContain("<script>alert(1)</script>");
    // The hidden option input value must be quote-safe (no attribute breakout).
    expect(res.body).not.toContain('value="<script>');
  });
});

// ── ADR-0021: a surpass proposal is something to acknowledge, not to execute ────
describe("approvals page — proposal-only records", () => {
  const proposalRow = (overrides: Record<string, unknown> = {}) => ({
    id: "p1",
    clientId: "c1",
    action: "meta_title_update",
    description: "Update the title",
    rationale: "r",
    triggeredBy: "gap-analysis:roofing",
    module: "serp-intelligence",
    riskLevel: "low",
    reversible: true,
    options: null,
    metadata: {
      proposalOnly: true,
      clientUrl: "https://acme.com/services/",
      targetRepo: "Quantum-L9/acme-site",
      sourceBranch: "release",
      targetPath: "src/pages/services/index.astro",
      proposedValue: "Best Roofer Austin TX",
    },
    ...overrides,
  });
  let app: FastifyInstance;

  beforeEach(async () => {
    dbResults.queue = [];
    dbResults.updates = [];
    app = Fastify();
    await app.register(formBody);
    await registerDashboard(app);
    await app.ready();
  });
  afterEach(async () => {
    await app.close();
  });

  async function render(row: Record<string, unknown>): Promise<string> {
    dbResults.queue = [[row], [{ name: "Acme", domain: "acme.com" }]];
    const res = await app.inject({ method: "GET", url: "/dashboard/approvals" });
    expect(res.statusCode).toBe(200);
    return res.body;
  }

  it("shows the target and value, and what accepting it does", async () => {
    const html = await render(proposalRow());

    expect(html).toContain("Quantum-L9/acme-site @ release");
    expect(html).toContain("src/pages/services/index.astro");
    expect(html).toContain("Best Roofer Austin TX");
    expect(html).toContain(
      "Website-Bot can import accepted proposals. Nothing changes on the site until you edit the " +
        "site specification and release it. SEO-Bot measures the result after a production " +
        "release that names this proposal.",
    );
    expect(html.match(/action="\/dashboard\/approve\/p1"/g)).toHaveLength(1);
    expect(html).toContain(">Accept for the next release</button>");
    expect(html).toContain('action="/dashboard/reject/p1"');
  });

  it.each([
    ["low", "good"],
    ["medium", "warning"],
    ["high", "critical"],
    ["critical", "critical"],
  ])("badges a %s-risk row as %s", async (riskLevel, badge) => {
    const html = await render(proposalRow({ riskLevel }));
    expect(html).toContain(`<span class="badge badge-${badge}">${riskLevel}</span>`);
  });

  it("escapes the LLM-written value and every other metadata field", async () => {
    const XSS = "<script>alert(1)</script>";
    const html = await render(
      proposalRow({
        metadata: {
          proposalOnly: true,
          clientUrl: XSS,
          targetRepo: XSS,
          sourceBranch: XSS,
          targetPath: XSS,
          proposedValue: XSS,
        },
      }),
    );
    expect(html).not.toContain(XSS);
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
  });

  it("says so when the record names no target or value", async () => {
    const html = await render(proposalRow({ metadata: { proposalOnly: true, targetRepo: null } }));
    expect(html).toContain("not configured");
    expect(html).toContain("none stated");
  });

  it("offers no accept control on a row that is not proposal-only", async () => {
    const html = await render(proposalRow({ metadata: { keyword: "roofing" } }));
    expect(html).not.toContain("Accept for the next release");
  });

  it("offers one plain approve control on a held action that carries no options", async () => {
    const html = await render(proposalRow({ metadata: { keyword: "roofing" }, options: null }));
    expect(html.match(/action="\/dashboard\/approve\/p1"/g)).toHaveLength(1);
    expect(html).toContain(">Approve</button>");
  });

  it("says an approved outreach is not sent by SEO-Bot", async () => {
    const html = await render(
      proposalRow({ action: "outreach_email_send", metadata: {}, triggeredBy: "cron:links" }),
    );
    expect(html).toContain("SEO-Bot sends no message and submits nothing to a third party itself.");
    expect(html).not.toContain("follow-up job");
  });

  it("says a held action is not carried out, and claims no job for a row without one", async () => {
    const html = await render(
      proposalRow({ action: "page_deletion", metadata: {}, triggeredBy: "PostHog data: x = 1" }),
    );
    expect(html).toContain("SEO-Bot does not carry out this action itself.");
    expect(html).not.toContain("follow-up job");
  });

  it.each([
    ["keyword_recovery", "serp:competitor-analysis", true],
    ["page_experience_repair", "vitals:check-all-sources", false],
  ])(
    "an intelligence proposal (%s) names the job accepting lets it queue",
    async (type, job, paid) => {
      const html = await render(
        proposalRow({ triggeredBy: `intelligence:${type}:fp1`, metadata: { proposalOnly: true } }),
      );
      expect(html).toContain(`<code>${job}</code>`);
      expect(html).toContain("when the intelligence rollout settings allow it");
      expect(html.includes("it can use paid providers")).toBe(paid);
      expect(html).toContain(">Accept for the next release</button>");
    },
  );

  it("says the outreach follow-up job drafts pitches and sends none", async () => {
    const html = await render(
      proposalRow({
        action: "outreach_email_send",
        triggeredBy: "intelligence:link_outreach_batch:fp1",
        metadata: {},
      }),
    );
    expect(html).toContain("<code>links:process-outreach</code>");
    expect(html).toContain("It drafts pitches and sends none; it can use paid providers.");
  });

  it("says when the follow-up job was already queued", async () => {
    const html = await render(
      proposalRow({
        triggeredBy: "intelligence:keyword_recovery:fp1",
        metadata: { proposalOnly: true, follow_up: { status: "queued" } },
      }),
    );
    expect(html).toContain("was already queued when this was proposed");
  });

  const ROW = "00000000-0000-4000-8000-000000000001";

  it.each(["approve", "reject", "withdraw-acceptance", "withdraw-release"])(
    "answers %s with a plain refusal when the id names no action",
    async (verb) => {
      const res = await app.inject({ method: "POST", url: `/dashboard/${verb}/not-an-id` });
      expect(res.statusCode).toBe(409);
      expect(res.body).toContain("Nothing was changed");
      expect(dbResults.updates).toEqual([]);
    },
  );

  it("records the acceptance when the form is posted", async () => {
    const res = await app.inject({
      method: "POST",
      url: `/dashboard/approve/${ROW}`,
      headers: { "content-type": "application/x-www-form-urlencoded" },
      payload: "",
    });
    expect(res.statusCode).toBe(302);
    expect(dbResults.updates).toEqual([
      expect.objectContaining({ status: "approved", selectedOption: null }),
    ]);
  });

  it.each(["approve", "reject"])("says so when %s finds the row already decided", async (verb) => {
    dbResults.updated = [];
    try {
      const res = await app.inject({ method: "POST", url: `/dashboard/${verb}/${ROW}` });
      expect(res.statusCode).toBe(409);
      expect(res.body).toContain("no longer pending");
    } finally {
      dbResults.updated = [{ id: "row" }];
    }
  });

  it("lists accepted and released proposals, escapes them, and says why one cannot be sent", async () => {
    const XSS = "<script>alert(1)</script>";
    const accepted = {
      id: "00000000-0000-4000-8000-000000000001",
      module: "serp-intelligence",
      action: XSS,
      description: XSS,
      rationale: XSS,
      options: null,
      selectedOption: null,
      approvedBy: "operator-dashboard",
      approvedAt: new Date("2026-12-20T10:00:00Z"),
      createdAt: new Date("2026-12-19T10:00:00Z"),
      metadata: { proposalOnly: true, clientUrl: `/a b${XSS}`, keyword: XSS },
      domain: "acme.example",
      canonicalId: "acme",
    };
    const released = {
      id: "p2",
      clientDomain: XSS,
      action: XSS,
      description: XSS,
      metadata: {
        release: { contractId: XSS, releasedAt: XSS },
        release_label: XSS,
        clientUrl: XSS,
      },
      executedAt: new Date("2026-12-20T10:00:00Z"),
      experimentStatus: "measuring",
      measurementEnd: new Date("2027-01-17T10:00:00Z"),
    };
    const sameRelease = {
      ...released,
      id: "p3",
      metadata: { ...released.metadata, release_label: "page_not_in_release" },
    };
    dbResults.queue = [[], [accepted], [released, sameRelease]];
    const res = await app.inject({ method: "GET", url: "/dashboard/approvals" });

    expect(res.statusCode).toBe(200);
    expect(res.body).not.toContain(XSS);
    expect(res.body).toContain("All clear");
    expect(res.body).toContain("Accepted, waiting for release (1)");
    expect(res.body).toContain(`action="/dashboard/withdraw-acceptance/${accepted.id}"`);
    expect(res.body).toContain("Website-Bot cannot import this: its page is not a page path.");
    expect(res.body).toContain("Released, being measured (2)");
    expect(res.body).toContain("until 2027-01-17 10:00");
    expect(res.body).toContain("This release has no such page");
    // One release, one button.
    expect(res.body.match(/\/dashboard\/withdraw-release\//g)).toHaveLength(1);
  });
});

// ── Contract C4: the operator surface over both planes ────────────────────────
//
// Two things carry weight here. First, the page reads through the reporting
// GATEWAY: querying the intelligence tables directly would be a second,
// unaudited read path, and the audit log exists so there is only one. Second,
// `rationale`, `hypothesis` and `learnings` are MODEL-AUTHORED free text that
// quotes evidence the bot read — they are the newest way a hostile value
// reaches an operator's session, and they are escaped like everything else.

describe("intelligence dashboard (contract C4)", () => {
  const XSS = "<script>alert(1)</script>";
  let app: FastifyInstance;

  beforeEach(async () => {
    dbResults.queue = [];
    reporting.rowsByView = new Map();
    reporting.failingViews = new Set();
    reporting.requests = [];
    reporting.refreshRows = [];
    reporting.refreshThrows = false;
    app = Fastify();
    await registerDashboard(app);
    await app.ready();
  });
  afterEach(async () => {
    await app.close();
  });

  it("reads every panel through the reporting gateway as the operator audience", async () => {
    const res = await app.inject({ method: "GET", url: "/dashboard/intelligence" });

    expect(res.statusCode).toBe(200);
    expect(reporting.requests.map((request) => request.view).sort()).toEqual([
      "intelligence_decisions_recent",
      "intelligence_experiments_pending",
      "intelligence_opportunities_live",
      "intelligence_outcomes_measured",
    ]);
    for (const request of reporting.requests) {
      expect(request.audience).toBe("operator");
    }
  });

  it("escapes model-authored rationale, hypothesis and learnings", async () => {
    // The bot's own reasoning text is the newest untrusted render input on this
    // page: it quotes keywords and page paths straight out of client data.
    reporting.rowsByView.set("intelligence_decisions_recent", [
      { client_name: "Acme", decision: "propose_action", opportunity_title: XSS, rationale: XSS },
    ]);
    reporting.rowsByView.set("intelligence_experiments_pending", [
      { client_name: "Acme", target_metric: "serp_position", entity_id: XSS, hypothesis: XSS },
    ]);
    reporting.rowsByView.set("intelligence_outcomes_measured", [
      { client_name: "Acme", verdict: "improved", target_metric: "serp_position", learnings: XSS },
    ]);
    reporting.rowsByView.set("intelligence_opportunities_live", [
      { client_name: XSS, title: XSS, target_url: XSS, score: "42.5", status: "open" },
    ]);

    const res = await app.inject({ method: "GET", url: "/dashboard/intelligence" });

    expect(res.body).not.toContain("<script>alert(1)</script>");
    expect(res.body).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
  });

  it("escapes a hostile materialized view name in the freshness line", async () => {
    reporting.refreshRows = [{ viewName: XSS, ageSeconds: 60, status: "ok" }];
    const res = await app.inject({ method: "GET", url: "/dashboard/intelligence" });
    expect(res.body).not.toContain("<script>alert(1)</script>");
  });

  it("surfaces snapshot age inline", async () => {
    // An operator reading a stale number without knowing it is stale is worse
    // served than one shown no number.
    reporting.refreshRows = [
      { viewName: "reporting.mv_portfolio_benchmarks", ageSeconds: 7200, status: "ok" },
    ];
    const res = await app.inject({ method: "GET", url: "/dashboard/intelligence" });
    expect(res.body).toContain("mv_portfolio_benchmarks");
    expect(res.body).toContain("120m");
  });

  it("degrades one failing panel instead of taking the page down", async () => {
    // These views arrive with migration 0005. A page that 500s wholesale
    // because one is missing takes the working panels with it.
    reporting.failingViews = new Set(["intelligence_outcomes_measured"]);
    reporting.rowsByView.set("intelligence_opportunities_live", [
      { client_name: "Acme", title: "Slow page", target_url: "/x", score: "42.5", status: "open" },
    ]);

    const res = await app.inject({ method: "GET", url: "/dashboard/intelligence" });

    expect(res.statusCode).toBe(200);
    expect(res.body).toContain("Slow page");
    expect(res.body).toContain("Unavailable:");
  });

  it("renders a stale-snapshot failure without failing the page", async () => {
    reporting.refreshThrows = true;
    const res = await app.inject({ method: "GET", url: "/dashboard/intelligence" });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain("Snapshot freshness unavailable");
  });

  it("does not render a null metric as the word null", async () => {
    reporting.rowsByView.set("intelligence_outcomes_measured", [
      {
        client_name: "Acme",
        verdict: "inconclusive",
        target_metric: "serp_position",
        baseline: null,
        measured: null,
        learnings: null,
      },
    ]);
    const res = await app.inject({ method: "GET", url: "/dashboard/intelligence" });
    expect(res.body).not.toContain(">null<");
    expect(res.body).toContain("—");
  });

  it("resolves /dashboard/intelligence as the page, not as a client id", async () => {
    const res = await app.inject({ method: "GET", url: "/dashboard/intelligence" });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain("Awaiting measurement");
  });
});
