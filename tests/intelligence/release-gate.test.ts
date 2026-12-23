/* L9_META
 * layer: test
 * role: intelligence_unit_test
 * status: active
 */

/**
 * The parts of the release gate that a mock ignoring its WHERE clause cannot see:
 * which rows the sweep asks for, and what happens when two sweeps ask at once.
 *
 * The store below holds state, so a claim made by one sweep is visible to the
 * other, and a failed transaction puts its writes back. The queries are rendered
 * from the real schema. Whether Postgres agrees with the rendered SQL is settled
 * in `tests/live/release-gate.live.test.ts`.
 */

import type { SQL } from "drizzle-orm";
import { getTableName, type Table } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { classifyActionForOrigin } from "../../src/core/execution-policy.js";

interface StoredAction {
  actionLogId: string;
  createdAt: Date;
  executedAt: Date | null;
  [column: string]: unknown;
}

const store = vi.hoisted(() => ({
  actions: [] as StoredAction[],
  /** `inTransaction` is false for a write that would survive a rollback. */
  inserts: [] as { table: string; values: Record<string, unknown>; inTransaction: boolean }[],
  wheres: [] as { kind: string; table: string; where: unknown }[],
  orders: [] as { table: string; terms: unknown[] }[],
  failInsertsInto: null as string | null,
}));

vi.mock("../../src/core/database/index.js", async (importOriginal) => {
  const { schema } = await importOriginal<typeof import("../../src/core/database/index.js")>();

  const select = () => {
    let table = "";
    const query = {
      from: (target: Table) => {
        table = getTableName(target);
        return query;
      },
      innerJoin: () => query,
      leftJoin: () => query,
      orderBy: (...terms: unknown[]) => {
        store.orders.push({ table, terms });
        return query;
      },
      where: (where: unknown) => {
        store.wheres.push({ kind: "select", table, where });
        return query;
      },
      limit: async () =>
        table === "action_log"
          ? store.actions.filter((row) => row.executedAt === null).map((row) => ({ ...row }))
          : [],
      // An aggregate read without a LIMIT: no follow-up was queued before.
      // biome-ignore lint/suspicious/noThenProperty: Drizzle's query builders are thenable.
      then: (resolve: (rows: unknown[]) => unknown) => Promise.resolve([]).then(resolve),
    };
    return query;
  };

  const handle = (inTransaction: boolean) => ({
    select,
    execute: async () => ({ rows: [] }),
    insert: (target: Table) => ({
      values: (values: Record<string, unknown>) => ({
        returning: async () => {
          const table = getTableName(target);
          if (store.failInsertsInto === table) throw new Error(`insert into ${table} failed`);
          store.inserts.push({ table, values, inTransaction });
          return [{ id: `${table}-${store.inserts.length}` }];
        },
      }),
    }),
    update: (target: Table) => ({
      set: (values: Record<string, unknown>) => ({
        where: (where: unknown) => {
          const table = getTableName(target);
          store.wheres.push({ kind: "update", table, where });
          const settled = Promise.resolve([] as unknown[]) as Promise<unknown[]> & {
            returning: () => Promise<unknown[]>;
          };
          settled.returning = async () => {
            if (table !== "action_log" || !(values.executedAt instanceof Date)) return [];
            const row = store.actions.find((candidate) => candidate.executedAt === null);
            if (!row) return [];
            row.executedAt = values.executedAt;
            return [{ id: row.actionLogId }];
          };
          return settled;
        },
      }),
    }),
  });

  const db = {
    ...handle(false),
    transaction: async <T>(work: (tx: unknown) => Promise<T>): Promise<T> => {
      const claims = store.actions.map((row) => row.executedAt);
      const inserted = store.inserts.length;
      try {
        return await work(handle(true));
      } catch (error) {
        store.actions.forEach((row, index) => {
          row.executedAt = claims[index];
        });
        const kept = store.inserts.slice(inserted).filter((insert) => !insert.inTransaction);
        store.inserts.length = inserted;
        store.inserts.push(...kept);
        throw error;
      }
    },
  };
  return { getDb: () => db, schema };
});

const rollout = vi.hoisted(() => ({
  mode: "route_safe",
  outreach: false,
  cap: undefined as number | undefined,
}));

vi.mock("../../src/core/config.js", () => ({
  getConfig: () => ({
    INTELLIGENCE_BASELINE_DAYS: 14,
    INTELLIGENCE_MEASUREMENT_DAYS: 28,
    INTELLIGENCE_MODE: rollout.mode,
    INTELLIGENCE_LLM_PLANNING_ENABLED: false,
    INTELLIGENCE_ALLOW_OUTREACH_ROUTING: rollout.outreach,
    INTELLIGENCE_ALLOW_SITE_MUTATION: false,
    DAILY_SPEND_CAP: rollout.cap,
  }),
}));

vi.mock("../../src/core/logger.js", () => ({
  createModuleLogger: () => ({ info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }),
}));

import { OFF_SITE_ACTIONS, requiresSiteRelease } from "../../src/intelligence/action-effects.js";
import { PLAN_TEMPLATES } from "../../src/intelligence/action-planner.js";
import { requestFollowUp } from "../../src/intelligence/follow-up.js";
import { queueApprovedFollowUps, sweepApprovedActions } from "../../src/intelligence/lifecycle.js";
import { resolveCapabilities } from "../../src/intelligence/mode.js";
import { confirmedRelease, readReleaseStamp } from "../../src/intelligence/release-stamp.js";

const NOW = new Date("2026-08-25T00:00:00Z");
const RELEASE = { contractId: "release-1", releasedAt: "2026-08-20T15:00:00.000Z" };

function releasedProposal(): StoredAction {
  return {
    actionLogId: "action-1",
    clientId: "3f1b0c4e-8a2d-4f6b-9c1e-2a7d5b3e9f04",
    action: "meta_title_update",
    module: "serp-intelligence",
    metadata: { proposalOnly: true, keyword: "roof repair", release: RELEASE },
    createdAt: new Date("2026-08-10T00:00:00Z"),
    executedAt: null,
    decisionId: null,
    opportunityId: null,
    opportunityType: null,
    targetUrl: null,
    targetKeyword: null,
    evidence: null,
  };
}

function rendered(kind: string, table: string): { sql: string; params: unknown[] } {
  const found = store.wheres.find((entry) => entry.kind === kind && entry.table === table);
  if (!found) throw new Error(`no ${kind} on ${table}`);
  return new PgDialect().sqlToQuery(found.where as SQL);
}

const inserted = (table: string) => store.inserts.filter((insert) => insert.table === table);

beforeEach(() => {
  store.actions = [];
  store.inserts = [];
  store.wheres = [];
  store.orders = [];
  store.failInsertsInto = null;
  rollout.mode = "route_safe";
  rollout.outreach = false;
  rollout.cap = undefined;
});

describe("two sweeps at once", () => {
  it("open one experiment for one release", async () => {
    store.actions = [releasedProposal()];
    const [first, second] = await Promise.all([
      sweepApprovedActions(NOW),
      sweepApprovedActions(NOW),
    ]);

    expect(first.length + second.length).toBe(1);
    expect(inserted("action_outcomes")).toHaveLength(1);
    expect(inserted("intelligence_experiments")).toHaveLength(1);
  });
});

describe("a measurement that cannot be opened", () => {
  it("gives the claim back, so a later sweep measures the release", async () => {
    store.actions = [releasedProposal()];
    store.failInsertsInto = "intelligence_experiments";
    await expect(sweepApprovedActions(NOW)).resolves.toEqual([]);
    expect(store.actions[0].executedAt).toBeNull();
    // Empty only because the outcome was written in the same transaction.
    expect(inserted("action_outcomes")).toHaveLength(0);

    store.failInsertsInto = null;
    await expect(sweepApprovedActions(NOW)).resolves.toHaveLength(1);
    expect(store.actions[0].executedAt).toEqual(new Date(RELEASE.releasedAt));
  });

  it("writes the outcome and the experiment inside the claim's transaction", async () => {
    store.actions = [releasedProposal()];
    await sweepApprovedActions(NOW);
    expect(store.inserts.map((insert) => [insert.table, insert.inTransaction])).toEqual([
      ["action_outcomes", true],
      ["intelligence_experiments", true],
    ]);
  });
});

describe("which rows the sweep asks for", () => {
  it("filters unreleased and off-site actions in SQL, so they cannot use up the LIMIT", async () => {
    await sweepApprovedActions(NOW);
    const { sql, params } = rendered("select", "action_log");

    expect(sql).toContain(`"action_log"."executed_at" is null`);
    expect(sql).toContain(`"action_log"."action" NOT IN (`);
    expect(sql).toContain(`#>> '{release,releasedAt}'`);
    expect(sql).toContain(`"action_log"."created_at"`);
    expect(params).toContain("approved");
    expect(params).toContain(NOW.toISOString());
    for (const action of OFF_SITE_ACTIONS) expect(params).toContain(action);
  });

  it("reaches proposal-only rows without a decision, and no other module's", async () => {
    await sweepApprovedActions(NOW);
    const { sql } = rendered("select", "action_log");
    expect(sql).toMatch(
      /coalesce\("action_log"\."metadata" @> '\{"proposalOnly": true\}'::jsonb, false\) OR EXISTS \(\s*SELECT 1 FROM "intelligence_decisions"\s+WHERE "intelligence_decisions"\."action_log_id" = "action_log"\."id"/,
    );
  });

  it("claims only a row nobody claimed", async () => {
    store.actions = [releasedProposal()];
    await sweepApprovedActions(NOW);
    expect(rendered("update", "action_log").sql).toContain(`"action_log"."executed_at" is null`);
  });

  it("puts rows that failed before behind every row that did not", async () => {
    await sweepApprovedActions(NOW);
    await queueApprovedFollowUps({ addJob: vi.fn() } as never);
    const first = store.orders.map((order) => new PgDialect().sqlToQuery(order.terms[0] as SQL));
    expect(first.map((term) => term.params)).toEqual([
      ["measurement_deferred_at"],
      ["follow_up_deferred_at"],
    ]);
    for (const term of first) expect(term.sql).toContain("NULLS FIRST");
  });
});

describe("which approvals get their follow-up job", () => {
  it("asks only for types the rollout gate routes, and only once per row", async () => {
    await queueApprovedFollowUps({ addJob: vi.fn() } as never);
    const { sql, params } = rendered("select", "action_log");
    // route_safe without the outreach flag. A blocked row must not be read at all:
    // it would wait in the LIMIT for as long as the operator keeps the flag off.
    expect(params).toContain("keyword_recovery");
    expect(params).not.toContain("link_outreach_batch");
    expect(sql).toContain(`-> 'follow_up' IS NULL`);
  });

  it("includes approved outreach once its flag is on, and nothing below the routing rung", async () => {
    rollout.outreach = true;
    await queueApprovedFollowUps({ addJob: vi.fn() } as never);
    expect(rendered("select", "action_log").params).toContain("link_outreach_batch");

    store.wheres = [];
    rollout.mode = "recommend";
    await expect(queueApprovedFollowUps({ addJob: vi.fn() } as never)).resolves.toBe(0);
    expect(store.wheres).toEqual([]);
  });
});

describe("a follow-up asked for while paid calls are off", () => {
  const ask = async (job: string) => {
    const addJob = vi.fn();
    const status = await requestFollowUp({
      scheduler: { addJob } as never,
      job,
      actionLogId: "action-1",
      clientId: "client-1",
      client: { id: "client-1", domain: "client.example", config: {} },
      capabilities: resolveCapabilities({
        mode: "route_safe",
        llmPlanningEnabled: false,
        allowOutreachRouting: false,
        allowSiteMutation: false,
      }),
      now: NOW,
    });
    return { status, queued: addJob.mock.calls.length };
  };

  it("waits when the job is paid, so the sweep asks again once they are on", async () => {
    rollout.cap = 0;
    expect(await ask("serp:competitor-analysis")).toEqual({ status: null, queued: 0 });
    expect(store.wheres.filter((where) => where.kind === "update")).toEqual([]);
    expect(await ask("vitals:check-all-sources")).toMatchObject({ queued: 1 });
    rollout.cap = undefined;
    expect(await ask("serp:competitor-analysis")).toMatchObject({ queued: 1 });
  });
});

describe("the classification", () => {
  it("names only actions the execution policy knows", () => {
    // From a composed origin an unknown action fails closed to critical, and no
    // off-site action is critical — so this catches a misspelt name.
    for (const action of OFF_SITE_ACTIONS) {
      expect(classifyActionForOrigin("intelligence:test", action).riskLevel, action).not.toBe(
        "critical",
      );
    }
  });

  it("treats every plan template but outreach as a site change", () => {
    for (const template of Object.values(PLAN_TEMPLATES)) {
      expect(requiresSiteRelease(template.action), template.action).toBe(!template.isOutreach);
    }
  });

  it("treats an unclassified action, and any proposal-only record, as a site change", () => {
    expect(requiresSiteRelease("an_action_nobody_classified")).toBe(true);
    expect(requiresSiteRelease("outreach_email_send", {})).toBe(false);
    expect(requiresSiteRelease("outreach_email_send", { proposalOnly: true })).toBe(true);
  });
});

describe("confirmedRelease", () => {
  const metadata = { release: RELEASE };
  const releasedAt = new Date(RELEASE.releasedAt);
  const ms = (offset: number) => new Date(releasedAt.getTime() + offset);

  it("accepts a release from the instant the proposal existed up to now", () => {
    expect(confirmedRelease({ metadata, createdAt: releasedAt }, releasedAt)).toEqual(RELEASE);
  });

  it("rejects a release from before the proposal was recorded", () => {
    expect(confirmedRelease({ metadata, createdAt: ms(1) }, NOW)).toBeNull();
  });

  it("rejects a release that has not happened yet", () => {
    expect(confirmedRelease({ metadata, createdAt: ms(-1000) }, ms(-1))).toBeNull();
  });
});

describe("readReleaseStamp", () => {
  it("returns the stamp and nothing else that was stored beside it", () => {
    expect(readReleaseStamp({ keyword: "k", release: { ...RELEASE, extra: 1 } })).toEqual(RELEASE);
  });

  it.each([
    ["no metadata", null],
    ["no release", {}],
    ["a string", { release: "release-1" }],
    ["a blank contract id", { release: { ...RELEASE, contractId: " " } }],
    ["a numeric contract id", { release: { ...RELEASE, contractId: 7 } }],
    ["a date without a time", { release: { ...RELEASE, releasedAt: "2026-08-20" } }],
    ["an instant without a zone", { release: { ...RELEASE, releasedAt: "2026-08-20T15:00:00" } }],
    ["a day that does not exist", { release: { ...RELEASE, releasedAt: "2026-02-30T15:00:00Z" } }],
  ])("reads %s as no stamp", (_label, metadata) => {
    expect(readReleaseStamp(metadata)).toBeNull();
  });
});
