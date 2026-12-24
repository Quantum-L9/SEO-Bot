/* L9_META
 * layer: test
 * role: intelligence_unit_test
 * status: active
 */

/**
 * The lifecycle is what stops the plane suppressing the problems it failed to
 * fix. Two behaviors carry that weight, and both fail SILENTLY when wrong:
 *
 *  - A verdict that closes an opportunity it should have reopened. `declined`
 *    and `unchanged` mean the remedy did not work and the problem is still
 *    there; marking those `resolved` would leave the fingerprint suppressed
 *    behind a terminal status and the bot would never look at it again.
 *  - A window opened on the wrong moment. An approval prepares a change and a
 *    release makes it, so the follow-up job belongs to the first and the outcome
 *    row and window to the second. Confusing them measures noise.
 *
 * Both are asserted here against the real transition rules, plus the claim
 * ordering that keeps a retried sweep from measuring the same change twice.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const CLIENT = "3f1b0c4e-8a2d-4f6b-9c1e-2a7d5b3e9f04";

const tables = vi.hoisted(() => ({
  clients: {
    __table: "clients",
    id: "clients.id",
    domain: "clients.domain",
    config: "clients.config",
  },
  intelligenceOpportunities: {
    __table: "opportunities",
    id: "opportunities.id",
    clientId: "opportunities.client_id",
    status: "opportunities.status",
    fingerprint: "opportunities.fingerprint",
    updatedAt: "opportunities.updated_at",
    createdAt: "opportunities.created_at",
    targetUrl: "opportunities.target_url",
    targetKeyword: "opportunities.target_keyword",
    evidence: "opportunities.evidence",
    opportunityType: "opportunities.opportunity_type",
  },
  intelligenceDecisions: {
    __table: "decisions",
    id: "decisions.id",
    opportunityId: "decisions.opportunity_id",
    actionLogId: "decisions.action_log_id",
  },
  intelligenceExperiments: { __table: "experiments", id: "experiments.id" },
  actionOutcomes: { __table: "action_outcomes", id: "action_outcomes.id" },
  actionLog: {
    __table: "action_log",
    id: "action_log.id",
    clientId: "action_log.client_id",
    action: "action_log.action",
    module: "action_log.module",
    status: "action_log.status",
    createdAt: "action_log.created_at",
    executedAt: "action_log.executed_at",
    metadata: "action_log.metadata",
  },
}));

const db = vi.hoisted(() => ({
  inserts: [] as { table: string; values: unknown }[],
  updates: [] as { table: string; values: unknown }[],
  /** Rows the next select() resolves to, consumed FIFO. */
  selectQueue: [] as unknown[],
  /** Rows the next update().returning() resolves to; empty = guard rejected. */
  updateReturns: [] as unknown[],
}));

vi.mock("../../src/core/database/index.js", () => {
  const thenable = (result: unknown) => {
    const p = Promise.resolve(result) as Promise<unknown> & Record<string, () => unknown>;
    for (const method of ["from", "where", "orderBy", "limit", "innerJoin", "leftJoin"]) {
      p[method] = () => p;
    }
    return p;
  };

  const instance = {
    insert: (table: { __table: string }) => ({
      values: (values: unknown) => ({
        returning: () => {
          db.inserts.push({ table: table.__table, values });
          return Promise.resolve([{ id: `${table.__table}-id-${db.inserts.length}` }]);
        },
      }),
    }),
    update: (table: { __table: string }) => ({
      set: (values: unknown) => ({
        where: () => {
          db.updates.push({ table: table.__table, values });
          const rows = db.updateReturns.shift() ?? [{ id: `${table.__table}-updated` }];
          const settled = Promise.resolve(rows) as Promise<unknown> & {
            returning: () => Promise<unknown>;
          };
          settled.returning = () => Promise.resolve(rows);
          return settled;
        },
      }),
    }),
    select: () => thenable(db.selectQueue.shift() ?? []),
    execute: () => Promise.resolve({ rows: [] }),
    transaction: <T>(work: (tx: unknown) => Promise<T>): Promise<T> => work(instance),
  };
  return { getDb: () => instance, schema: tables };
});

vi.mock("../../src/core/config.js", () => ({
  getConfig: () => ({
    INTELLIGENCE_BASELINE_DAYS: 14,
    INTELLIGENCE_MEASUREMENT_DAYS: 28,
    INTELLIGENCE_OPPORTUNITY_EXPIRY_DAYS: 30,
    INTELLIGENCE_SIGNAL_COOLDOWN_DAYS: 7,
    // The sweep queues a non-outreach follow-up job, which needs the routing rung.
    INTELLIGENCE_MODE: "route_safe",
    INTELLIGENCE_LLM_PLANNING_ENABLED: false,
    INTELLIGENCE_ALLOW_OUTREACH_ROUTING: false,
    INTELLIGENCE_ALLOW_SITE_MUTATION: false,
  }),
}));

vi.mock("../../src/core/logger.js", () => ({
  createModuleLogger: () => ({ info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }),
}));

import { isBullMqSafeJobId } from "../../src/core/job-id.js";
import {
  ACTIVE_OPPORTUNITY_STATUSES,
  applyVerdictToOpportunity,
  assertLifecycleConfig,
  attributionEntityFromStored,
  expireStaleOpportunities,
  markOpportunityActioned,
  measurementFromProposal,
  OPPORTUNITY_STATUSES,
  queueApprovedFollowUps,
  statusForVerdict,
  sweepApprovedActions,
  TERMINAL_OPPORTUNITY_STATUSES,
} from "../../src/intelligence/lifecycle.js";

const addJob = vi.fn();
const scheduler = { addJob } as unknown as never;

function rowsFor(table: string): Record<string, unknown>[] {
  return db.inserts
    .filter((insert) => insert.table === table)
    .map((insert) => insert.values as Record<string, unknown>);
}

function updatesFor(table: string): Record<string, unknown>[] {
  return db.updates
    .filter((update) => update.table === table)
    .map((update) => update.values as Record<string, unknown>);
}

beforeEach(() => {
  db.inserts = [];
  db.updates = [];
  db.selectQueue = [];
  db.updateReturns = [];
  addJob.mockClear();
});

// ─── The transition rule ─────────────────────────────────────────────────────

describe("statusForVerdict", () => {
  it("resolves only on a measured improvement", () => {
    expect(statusForVerdict("improved")).toBe("resolved");
  });

  it("REOPENS on a refuted or flat remedy rather than closing it", () => {
    // This is the whole point of the contract. A remedy that did not work
    // leaves the problem in place; closing the opportunity would suppress its
    // fingerprint behind a terminal status and the bot would go quiet on
    // exactly the problems it failed to fix.
    expect(statusForVerdict("declined")).toBe("open");
    expect(statusForVerdict("unchanged")).toBe("open");
  });

  it("invents no transition from an absence of evidence", () => {
    expect(statusForVerdict("inconclusive")).toBeNull();
  });

  it("keeps the status vocabulary closed and the terminal set disjoint from the live set", () => {
    expect([...OPPORTUNITY_STATUSES].sort()).toEqual(["actioned", "expired", "open", "resolved"]);
    for (const status of TERMINAL_OPPORTUNITY_STATUSES) {
      expect(ACTIVE_OPPORTUNITY_STATUSES).not.toContain(status);
    }
  });
});

describe("markOpportunityActioned", () => {
  it("moves an open opportunity to actioned", async () => {
    await expect(markOpportunityActioned("opp-1")).resolves.toBe(true);
    expect(updatesFor("opportunities")[0].status).toBe("actioned");
  });

  it("reports false when the status guard rejected the move", async () => {
    // A resolved or expired opportunity must not be walked backwards by a
    // retried run — BullMQ is at-least-once.
    db.updateReturns = [[]];
    await expect(markOpportunityActioned("opp-1")).resolves.toBe(false);
  });
});

describe("applyVerdictToOpportunity", () => {
  it("resolves the opportunity behind an improved experiment", async () => {
    db.selectQueue = [[{ opportunityId: "opp-7" }]];
    const result = await applyVerdictToOpportunity("decision-1", "improved");
    expect(result).toEqual({ opportunityId: "opp-7", status: "resolved" });
    expect(updatesFor("opportunities")[0].status).toBe("resolved");
  });

  it("reopens the opportunity behind a declined experiment", async () => {
    db.selectQueue = [[{ opportunityId: "opp-7" }]];
    const result = await applyVerdictToOpportunity("decision-1", "declined");
    expect(result?.status).toBe("open");
  });

  it("writes nothing for an inconclusive verdict — and does not even look up the decision", async () => {
    db.selectQueue = [[{ opportunityId: "opp-7" }]];
    const result = await applyVerdictToOpportunity("decision-1", "inconclusive");

    expect(result).toBeNull();
    expect(updatesFor("opportunities")).toHaveLength(0);
    // The queued decision row is untouched: too little data to judge is not a
    // reason to move an opportunity anywhere.
    expect(db.selectQueue).toHaveLength(1);
  });

  it("tolerates an orphaned link instead of throwing", async () => {
    // A decision with a null opportunity_id is the orphaned-FK case. One broken
    // link must not abort a whole attribution pass.
    db.selectQueue = [[{ opportunityId: null }]];
    await expect(applyVerdictToOpportunity("decision-1", "improved")).resolves.toBeNull();

    await expect(applyVerdictToOpportunity(null, "improved")).resolves.toBeNull();
  });

  it("does not transition an opportunity that is no longer actioned", async () => {
    db.selectQueue = [[{ opportunityId: "opp-7" }]];
    db.updateReturns = [[]];
    await expect(applyVerdictToOpportunity("decision-1", "improved")).resolves.toBeNull();
  });
});

describe("expireStaleOpportunities", () => {
  it("expires aged rows and reports how many moved", async () => {
    db.updateReturns = [[{ id: "opp-1" }, { id: "opp-2" }]];
    await expect(expireStaleOpportunities(new Date("2026-08-31T00:00:00Z"), 30)).resolves.toBe(2);
    expect(updatesFor("opportunities")[0].status).toBe("expired");
  });

  it("is a no-op when nothing has aged out", async () => {
    db.updateReturns = [[]];
    await expect(expireStaleOpportunities(new Date(), 30)).resolves.toBe(0);
  });
});

describe("assertLifecycleConfig", () => {
  it("accepts an expiry window that outlasts the cooldown", () => {
    expect(() =>
      assertLifecycleConfig({
        INTELLIGENCE_OPPORTUNITY_EXPIRY_DAYS: 30,
        INTELLIGENCE_SIGNAL_COOLDOWN_DAYS: 7,
      }),
    ).not.toThrow();
  });

  it("rejects an expiry window inside the cooldown", () => {
    // Inside the cooldown a repeat observation is suppressed and writes no new
    // opportunity row. An expiry window shorter than that reads ordinary
    // suppression as the problem going away, and expires live work.
    for (const expiry of [7, 3]) {
      expect(() =>
        assertLifecycleConfig({
          INTELLIGENCE_OPPORTUNITY_EXPIRY_DAYS: expiry,
          INTELLIGENCE_SIGNAL_COOLDOWN_DAYS: 7,
        }),
      ).toThrow(/must exceed/);
    }
  });
});

// ─── Attribution entity from a stored row ────────────────────────────────────

describe("attributionEntityFromStored", () => {
  const row = {
    targetKeyword: "roofing austin",
    targetUrl: "/roofing",
    evidence: {
      signals: [
        { signal_type: "keyword_drop", evidence: { keyword: "roofing austin" } },
        { signal_type: "citation_rate_down", evidence: { platform: "perplexity" } },
      ],
    },
  };

  it("measures SERP position against the keyword and exit rate against the page", () => {
    expect(attributionEntityFromStored("serp_position", row)).toBe("roofing austin");
    expect(attributionEntityFromStored("page_exit_rate", row)).toBe("/roofing");
  });

  it("recovers the platform for citation rate from the stored signal evidence", () => {
    // The sweep runs long after the run that produced the opportunity, so the
    // platform is only available as the JSON the scorer wrote.
    expect(attributionEntityFromStored("aeo_citation_rate", row)).toBe("perplexity");
  });

  it("returns null rather than guessing when no platform was recorded", () => {
    expect(
      attributionEntityFromStored("aeo_citation_rate", { ...row, evidence: { signals: [] } }),
    ).toBeNull();
    expect(attributionEntityFromStored("aeo_citation_rate", { ...row, evidence: null })).toBeNull();
  });
});

describe("measurementFromProposal", () => {
  it("judges a surpass proposal by the keyword it set out to win", () => {
    expect(
      measurementFromProposal("meta_title_update", {
        keyword: "roof repair",
        clientUrl: "https://client.example/roofing/",
      }),
    ).toMatchObject({ targetMetric: "serp_position", entityId: "roof repair" });
  });

  it("falls back to the page when no keyword was recorded", () => {
    expect(
      measurementFromProposal("faq_content_update", {
        keyword: null,
        clientUrl: "https://client.example/roofing/?utm=x",
      }),
    ).toMatchObject({ targetMetric: "page_exit_rate", entityId: "/roofing" });
  });

  it("judges a proposal made because an engine did not cite the site by that engine", () => {
    const clientUrl = "https://client.example/roofing/";
    expect(
      measurementFromProposal("faq_content_add", {
        clientUrl,
        measurement: { metric: "aeo_citation_rate", platform: "perplexity" },
      }),
    ).toMatchObject({ targetMetric: "aeo_citation_rate", entityId: "perplexity" });
    // Anything it cannot read is judged as before.
    for (const measurement of [null, "x", { metric: "aeo_citation_rate" }, { platform: "p" }]) {
      expect(measurementFromProposal("faq_content_add", { clientUrl, measurement })).toMatchObject({
        targetMetric: "page_exit_rate",
      });
    }
  });

  it("returns null when the record names neither", () => {
    expect(measurementFromProposal("faq_content_update", { keyword: " " })).toBeNull();
    expect(measurementFromProposal("faq_content_update", null)).toBeNull();
  });
});

// ─── After an approval, and after a release ──────────────────────────────────

const CREATED_AT = new Date("2026-08-19T09:00:00Z");
const RELEASED_AT = new Date("2026-08-20T15:00:00Z");
const RELEASE = { contractId: "release-1", releasedAt: "2026-08-20T15:00:00Z" };
const NOW = new Date("2026-08-25T00:00:00Z");

/** An approved site change whose release Website-Bot has confirmed. */
function releasedRow(overrides: Record<string, unknown> = {}) {
  return {
    actionLogId: "action-1",
    clientId: CLIENT,
    action: "faq_content_add",
    module: "serp-intelligence",
    metadata: { release: RELEASE },
    createdAt: CREATED_AT,
    decisionId: "decision-1",
    opportunityId: "opp-1",
    opportunityType: "keyword_drop_plus_page_experience",
    targetUrl: "/roofing",
    targetKeyword: "roofing austin",
    evidence: { signals: [] },
    ...overrides,
  };
}

describe("queueApprovedFollowUps", () => {
  const approved = (overrides: Record<string, unknown> = {}) => ({
    actionLogId: "action-1",
    clientId: CLIENT,
    opportunityType: "keyword_drop_plus_page_experience",
    clientDomain: "client.example",
    clientConfig: { canonicalClientId: "client-a" },
    ...overrides,
  });

  it("queues the preparation job on approval, with the fan-out's payload", async () => {
    db.selectQueue = [[approved()]];
    await expect(queueApprovedFollowUps(scheduler)).resolves.toBe(1);

    expect(addJob).toHaveBeenCalledWith(
      "serp:generate-surpass-plan",
      // A handler reads domain and config off the payload and never looks them up.
      {
        clientId: CLIENT,
        clientDomain: "client.example",
        clientConfig: { canonicalClientId: "client-a" },
      },
      { jobId: expect.stringContaining("serp-generate-surpass-plan") },
    );
    // Preparing a change is not making it: nothing is claimed, recorded or measured.
    expect(updatesFor("action_log").every((values) => !("executedAt" in values))).toBe(true);
    expect(db.inserts).toHaveLength(0);
  });

  it("presents one job id per client, job and UTC day, and one BullMQ accepts", async () => {
    // The retry protection: a sweep that dies between the enqueue and the record,
    // or two sweeps at once, must collapse into one job.
    const day = new Date("2026-08-25T23:59:59Z");
    const other = { actionLogId: "action-2" };
    db.selectQueue = [[approved()], [], [approved(other)], [], [approved(other)]];
    await queueApprovedFollowUps(scheduler, 50, day);
    await queueApprovedFollowUps(scheduler, 50, day);
    await queueApprovedFollowUps(scheduler, 50, new Date("2026-08-26T00:00:00Z"));

    const [first, second, nextDay] = addJob.mock.calls.map((call) => call[2].jobId as string);
    expect(first).toBe(`intel~${CLIENT}~serp-generate-surpass-plan~2026-08-25`);
    expect(second).toBe(first);
    expect(nextDay).not.toBe(first);
    expect(isBullMqSafeJobId(first)).toBe(true);
  });

  it("queues nothing for an action today's run already covers, and records it as handled", async () => {
    db.selectQueue = [[approved()], [{ at: "2026-08-25T01:00:00.000Z" }]];
    await expect(
      queueApprovedFollowUps(scheduler, 50, new Date("2026-08-25T20:00:00Z")),
    ).resolves.toBe(0);
    expect(addJob).not.toHaveBeenCalled();
    expect(updatesFor("action_log")).toHaveLength(1);
  });

  it("skips a client without a domain rather than queueing a broken job", async () => {
    db.selectQueue = [[approved({ clientDomain: null }), approved({ actionLogId: "action-2" })]];
    await expect(queueApprovedFollowUps(scheduler)).resolves.toBe(1);
    expect(addJob).toHaveBeenCalledTimes(1);
    expect(addJob.mock.calls[0][1].clientDomain).toBe("client.example");
  });

  it("goes on to the next action when the queue refuses one", async () => {
    addJob.mockRejectedValueOnce(new Error("Redis connection lost"));
    db.selectQueue = [[approved(), approved({ actionLogId: "action-2" })]];
    await expect(queueApprovedFollowUps(scheduler)).resolves.toBe(1);
  });

  it("does nothing without a scheduler", async () => {
    db.selectQueue = [[approved()]];
    await expect(queueApprovedFollowUps(undefined)).resolves.toBe(0);
    expect(db.updates).toHaveLength(0);
  });

  it("never queues the gated live-site write job", async () => {
    // AGENTS §9: serp:execute-surpass-plans stays off TRIGGERABLE_JOBS, and an
    // operator approval is not a licence for this plane to reach it.
    db.selectQueue = [[approved()]];
    await queueApprovedFollowUps(scheduler);
    expect(addJob).toHaveBeenCalled();
    for (const [jobName] of addJob.mock.calls) {
      expect(jobName).not.toBe("serp:execute-surpass-plans");
    }
  });
});

describe("sweepApprovedActions", () => {
  it("gives a released site change its outcome row and window, linked together", async () => {
    db.selectQueue = [[releasedRow()]];
    const pickups = await sweepApprovedActions(NOW);

    expect(pickups).toHaveLength(1);
    expect(rowsFor("action_outcomes")).toHaveLength(1);
    const [experiment] = rowsFor("experiments");
    expect(experiment.decisionId).toBe("decision-1");
    expect(experiment.actionOutcomeId).toBe(pickups[0].actionOutcomeId);
  });

  it("anchors every date to the release, not to the approval or the sweep", async () => {
    db.selectQueue = [[releasedRow()]];
    await sweepApprovedActions(NOW);

    expect(rowsFor("action_outcomes")[0].executedAt).toEqual(RELEASED_AT);
    expect(updatesFor("action_log")[0]).toEqual({
      executedAt: RELEASED_AT,
      executionResult: "released by Website-Bot in release-1",
    });
    const [experiment] = rowsFor("experiments");
    expect(experiment.baselineStart).toEqual(new Date("2026-08-06T15:00:00Z"));
    expect(experiment.baselineEnd).toEqual(RELEASED_AT);
    expect(experiment.measurementStart).toEqual(RELEASED_AT);
    expect(experiment.measurementEnd).toEqual(new Date("2026-09-17T15:00:00Z"));
  });

  it("leaves an approved action alone until its release is confirmed", async () => {
    // Rows the query would already have excluded, handed over anyway: the typed
    // reader is the authority on what counts as a release.
    const waiting = [
      {},
      null,
      { release: "release-1" },
      { release: { contractId: "", releasedAt: RELEASE.releasedAt } },
      { release: { contractId: "release-1" } },
      { release: { contractId: "release-1", releasedAt: "last tuesday" } },
      { release: { contractId: "release-1", releasedAt: "2026-02-30T00:00:00Z" } },
      // After the sweep, and before the proposal existed.
      { release: { contractId: "release-1", releasedAt: "2026-08-26T00:00:00Z" } },
      { release: { contractId: "release-1", releasedAt: "2026-08-19T08:59:59Z" } },
    ].map((metadata) => releasedRow({ metadata }));
    // No release ships a mail, so a stamp on one means nothing.
    waiting.push(
      releasedRow({ action: "outreach_email_send", opportunityType: "link_outreach_batch" }),
    );
    db.selectQueue = [waiting];

    await expect(sweepApprovedActions(NOW)).resolves.toEqual([]);
    // Not claimed, so the row is still there to measure once the stamp arrives.
    expect(db.updates).toHaveLength(0);
    expect(db.inserts).toHaveLength(0);
  });

  it("measures a released surpass proposal, which has no decision row", async () => {
    db.selectQueue = [
      [
        releasedRow({
          action: "meta_title_update",
          decisionId: null,
          opportunityId: null,
          opportunityType: null,
          targetUrl: null,
          targetKeyword: null,
          evidence: null,
          metadata: {
            proposalOnly: true,
            keyword: "roof repair austin",
            clientUrl: "https://client.example/roofing/",
            release: RELEASE,
          },
        }),
      ],
    ];
    const pickups = await sweepApprovedActions(NOW);

    expect(pickups[0].decisionId).toBeNull();
    expect(rowsFor("experiments")[0]).toMatchObject({
      decisionId: null,
      targetMetric: "serp_position",
      entityType: "keyword",
      entityId: "roof repair austin",
      baselineEnd: RELEASED_AT,
    });
  });

  it("shares the experiment a proposal of the same release already opened", async () => {
    db.selectQueue = [[releasedRow()], [{ id: "experiment-9", result: {} }]];
    const pickups = await sweepApprovedActions(NOW);

    expect(rowsFor("experiments")).toHaveLength(0);
    // Still recorded as released, with an outcome row of its own.
    expect(rowsFor("action_outcomes")).toHaveLength(1);
    expect(updatesFor("action_log")[0].executedAt).toEqual(RELEASED_AT);
    expect(pickups[0].experimentId).toBe("experiment-9");
  });

  it("applies the verdict at once when the shared experiment was already measured", async () => {
    db.selectQueue = [
      [releasedRow()],
      [{ id: "experiment-9", result: { verdict: "improved" } }],
      [{ opportunityId: "opp-1" }],
    ];
    await sweepApprovedActions(NOW);
    expect(updatesFor("opportunities").map((row) => row.status)).toEqual(["actioned", "resolved"]);
  });

  it("claims the row before acting, so a retried sweep cannot measure it twice", async () => {
    db.selectQueue = [[releasedRow()]];
    // The claim update finds nothing left to stamp — another sweep got there.
    db.updateReturns = [[]];

    await expect(sweepApprovedActions(NOW)).resolves.toEqual([]);
    expect(rowsFor("action_outcomes")).toHaveLength(0);
    expect(rowsFor("experiments")).toHaveLength(0);
  });

  it("records the release even when no metric can judge it", async () => {
    // budget_review has no plan template: its remedy is operator attention, not
    // a site change. The outcome row still exists; the window honestly does not.
    db.selectQueue = [[releasedRow({ opportunityType: "budget_review" })]];
    const pickups = await sweepApprovedActions(NOW);

    expect(rowsFor("action_outcomes")).toHaveLength(1);
    expect(rowsFor("experiments")).toHaveLength(0);
    expect(pickups[0].experimentId).toBeNull();
  });

  it("moves the opportunity to actioned", async () => {
    db.selectQueue = [[releasedRow()]];
    await sweepApprovedActions(NOW);
    expect(updatesFor("opportunities").some((row) => row.status === "actioned")).toBe(true);
  });
});
