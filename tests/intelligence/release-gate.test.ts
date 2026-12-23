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
  executedAt: Date | null;
  [column: string]: unknown;
}

const store = vi.hoisted(() => ({
  actions: [] as StoredAction[],
  inserts: [] as { table: string; values: Record<string, unknown> }[],
  wheres: [] as { kind: string; table: string; where: unknown }[],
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
      leftJoin: () => query,
      where: (where: unknown) => {
        store.wheres.push({ kind: "select", table, where });
        return query;
      },
      limit: async () =>
        table === "action_log"
          ? store.actions.filter((row) => row.executedAt === null).map((row) => ({ ...row }))
          : [],
    };
    return query;
  };

  const db = {
    select,
    insert: (target: Table) => ({
      values: (values: Record<string, unknown>) => ({
        returning: async () => {
          const table = getTableName(target);
          if (store.failInsertsInto === table) throw new Error(`insert into ${table} failed`);
          store.inserts.push({ table, values });
          return [{ id: `${table}-${store.inserts.length}` }];
        },
      }),
    }),
    update: (target: Table) => ({
      set: (values: { executedAt?: Date }) => ({
        where: (where: unknown) => {
          const table = getTableName(target);
          store.wheres.push({ kind: "update", table, where });
          return {
            returning: async () => {
              if (table !== "action_log") return [];
              const row = store.actions.find((candidate) => candidate.executedAt === null);
              if (!row) return [];
              row.executedAt = values.executedAt ?? null;
              return [{ id: row.actionLogId }];
            },
          };
        },
      }),
    }),
    transaction: async <T>(work: (tx: unknown) => Promise<T>): Promise<T> => {
      const claims = store.actions.map((row) => row.executedAt);
      const inserted = store.inserts.length;
      try {
        return await work(db);
      } catch (error) {
        store.actions.forEach((row, index) => {
          row.executedAt = claims[index];
        });
        store.inserts.length = inserted;
        throw error;
      }
    },
  };
  return { getDb: () => db, schema };
});

vi.mock("../../src/core/config.js", () => ({
  getConfig: () => ({
    INTELLIGENCE_BASELINE_DAYS: 14,
    INTELLIGENCE_MEASUREMENT_DAYS: 28,
    INTELLIGENCE_MODE: "route_safe",
    INTELLIGENCE_LLM_PLANNING_ENABLED: false,
    INTELLIGENCE_ALLOW_OUTREACH_ROUTING: false,
    INTELLIGENCE_ALLOW_SITE_MUTATION: false,
  }),
}));

vi.mock("../../src/core/logger.js", () => ({
  createModuleLogger: () => ({ info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }),
}));

import {
  requiresSiteRelease,
  SELF_PERFORMED_ACTIONS,
} from "../../src/intelligence/action-effects.js";
import { PLAN_TEMPLATES } from "../../src/intelligence/action-planner.js";
import { sweepApprovedActions } from "../../src/intelligence/lifecycle.js";
import { measureDueExperiments } from "../../src/intelligence/outcome-attributor.js";
import { readReleaseStamp } from "../../src/intelligence/release-stamp.js";

const NOW = new Date("2026-08-25T00:00:00Z");
const RELEASE = { contractId: "release-1", releasedAt: "2026-08-20T15:00:00.000Z" };

function releasedProposal(): StoredAction {
  return {
    actionLogId: "action-1",
    clientId: "3f1b0c4e-8a2d-4f6b-9c1e-2a7d5b3e9f04",
    action: "meta_title_update",
    module: "serp-intelligence",
    metadata: { proposalOnly: true, keyword: "roof repair", release: RELEASE },
    approvedAt: new Date("2026-08-10T00:00:00Z"),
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
  store.failInsertsInto = null;
});

describe("two sweeps at once", () => {
  it("open one experiment for one release", async () => {
    store.actions = [releasedProposal()];
    const [first, second] = await Promise.all([
      sweepApprovedActions(undefined, NOW),
      sweepApprovedActions(undefined, NOW),
    ]);

    expect(first.length + second.length).toBe(1);
    expect(inserted("action_outcomes")).toHaveLength(1);
    expect(inserted("intelligence_experiments")).toHaveLength(1);
  });
});

describe("a measurement that cannot be opened", () => {
  it("gives the claim back, so the next sweep measures the release", async () => {
    store.actions = [releasedProposal()];
    store.failInsertsInto = "intelligence_experiments";
    await expect(sweepApprovedActions(undefined, NOW)).resolves.toEqual([]);
    expect(store.actions[0].executedAt).toBeNull();
    expect(inserted("action_outcomes")).toHaveLength(0);

    store.failInsertsInto = null;
    await expect(sweepApprovedActions(undefined, NOW)).resolves.toHaveLength(1);
    expect(store.actions[0].executedAt).toEqual(new Date(RELEASE.releasedAt));
  });
});

describe("which rows the sweep asks for", () => {
  it("filters unreleased site changes in SQL, so they cannot use up the LIMIT", async () => {
    await sweepApprovedActions(undefined, NOW);
    const { sql, params } = rendered("select", "action_log");

    expect(sql).toContain(`"action_log"."executed_at" is null`);
    expect(sql).toContain(`"action_log"."action" NOT IN (`);
    expect(sql).toContain(`#>> '{release,releasedAt}'`);
    expect(params).toContain("approved");
    expect(params).toContain(NOW.toISOString());
    for (const action of SELF_PERFORMED_ACTIONS) expect(params).toContain(action);
  });

  it("reaches proposal-only rows without a decision, and no other module's", async () => {
    await sweepApprovedActions(undefined, NOW);
    const { sql } = rendered("select", "action_log");
    expect(sql).toMatch(
      /"intelligence_decisions"\."id" is not null or coalesce\("action_log"\."metadata" @> '\{"proposalOnly": true\}'/,
    );
  });
});

describe("windows opened before site changes waited for a release", () => {
  it("are closed without a verdict before anything is measured", async () => {
    await measureDueExperiments(NOW);
    const [first] = store.wheres;
    expect(first).toMatchObject({ kind: "update", table: "intelligence_experiments" });
    const { sql } = rendered("update", "intelligence_experiments");
    expect(sql).toContain("EXISTS");
    expect(sql).toContain("AND NOT (CASE");
  });
});

describe("the classification", () => {
  it("names only actions the execution policy knows", () => {
    // From a composed origin an unknown action fails closed to critical, and no
    // self-performed action is critical — so this catches a misspelt name.
    for (const action of SELF_PERFORMED_ACTIONS) {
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
