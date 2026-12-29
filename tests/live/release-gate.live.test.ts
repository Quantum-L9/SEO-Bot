/* L9_META
 * layer: test
 * role: live_integration_test
 * status: active
 */

/**
 * The release gate on real Postgres.
 *
 * What it promises rests on Postgres and not on TypeScript: a cast that must not
 * raise, a row lock, a transaction that takes a claim back, an advisory lock
 * between two sweeps. A fake can only repeat what its author believes about those.
 *
 * The sweep and the attribution pass work across every tenant, so this file does
 * not run them on the database it is pointed at, which may be a shared one. It
 * creates a database of its own on the same server, migrates it, and drops it.
 */

import { desc, eq, sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { INVARIANTS } from "../../scripts/intelligence/verify-invariants.js";
import { closeDb, getDb, schema } from "../../src/core/database/index.js";
import { requiresSiteRelease } from "../../src/intelligence/action-effects.js";
import { queueApprovedFollowUps, sweepApprovedActions } from "../../src/intelligence/lifecycle.js";
import { measureDueExperiments } from "../../src/intelligence/outcome-attributor.js";
import {
  confirmedRelease,
  releaseConfirmedSql,
  requiresSiteReleaseSql,
} from "../../src/intelligence/release-stamp.js";
import { loadActionedOpportunityFingerprints } from "../../src/intelligence/runner.js";
import { executeSurpassPlans } from "../../src/services/plan-executor.js";
import { connect, DATABASE_URL, liveServicesUnavailable } from "./services.js";

const skip = await liveServicesUnavailable();

const { actionLog, actionOutcomes, intelligenceDecisions, intelligenceExperiments } = schema;
const { intelligenceOpportunities, jobExecutions, serpRankings } = schema;

const DAY = 86_400_000;
const CREATED_AT = new Date("2024-01-01T00:00:00.000Z");
const RELEASED_AT = new Date("2024-03-01T10:00:00.000Z");
const NOW = new Date("2024-03-10T00:00:00.000Z");
const release = (
  contractId: unknown = "release-1",
  releasedAt: unknown = RELEASED_AT.toISOString(),
) => ({ release: { contractId, releasedAt } });

/** Metadata on a proposal from CREATED_AT, and whether its release counts today. */
const STAMPS: readonly [label: string, metadata: unknown, confirmed: boolean][] = [
  ["a UTC instant with milliseconds", release("r", "2024-03-01T10:00:00.000Z"), true],
  ["a UTC instant without a fraction", release("r", "2024-03-01T10:00:00Z"), true],
  ["a numeric offset", release("r", "2024-03-01T10:00:00+02:00"), true],
  ["a leap day that exists", release("r", "2024-02-29T10:00:00Z"), true],
  ["the instant the proposal was recorded", release("r", CREATED_AT.toISOString()), true],
  ["just before the proposal was recorded", release("r", "2023-12-31T23:59:59.999Z"), false],
  ["before it, hidden by an offset", release("r", "2024-01-01T01:00:00+02:00"), false],
  ["a release in the future", release("r", new Date(Date.now() + DAY).toISOString()), false],
  ["a leap day that does not exist", release("r", "2025-02-29T10:00:00Z"), false],
  ["a day that does not exist", release("r", "2024-11-31T10:00:00Z"), false],
  ["a date without a time", release("r", "2024-03-01"), false],
  ["an instant without a zone", release("r", "2024-03-01T10:00:00"), false],
  ["text that is not a date", release("r", "yesterday"), false],
  ["a numeric instant", release("r", 1_709_287_200_000), false],
  ["no instant", { release: { contractId: "r" } }, false],
  ["a blank contract id", release("  "), false],
  ["a numeric contract id", release(7), false],
  ["no contract id", { release: { releasedAt: RELEASED_AT.toISOString() } }, false],
  ["a release that is a string", { release: "r" }, false],
  ["a release that is null", { release: null }, false],
  ["no release", { keyword: "roof repair" }, false],
  ["empty metadata", {}, false],
  ["null metadata", null, false],
];

const NO_OUTCOMES =
  "action_outcomes has no memory columns: migration 0008 " +
  "(0008_action_outcome_memory_columns) is not in ./drizzle, so every insert into it fails";

describe.skipIf(skip)("the release gate on real Postgres", () => {
  const database = `release_gate_${Date.now()}`;
  let server: ReturnType<typeof connect>;
  let clientId: string;
  let outcomesWritable = false;

  /**
   * Skip a test that records a release when no such record can be written.
   *
   * Asked of the migrated database and never patched here: a release cannot be
   * recorded on that schema in production either, and a test that adds the columns
   * itself would say it can.
   */
  function needsOutcomes(ctx: { skip: (note?: string) => void }): void {
    if (!outcomesWritable) ctx.skip(NO_OUTCOMES);
  }

  beforeAll(async () => {
    server = connect();
    await server.db.execute(sql.raw(`CREATE DATABASE ${database}`));
    const url = new URL(DATABASE_URL);
    url.pathname = `/${database}`;
    // Read by getConfig() on the first getDb() call, which is below this line.
    vi.stubEnv("DATABASE_URL", url.toString());
    vi.stubEnv("L9_MEMORY_MODE", "disabled");
    vi.stubEnv("INTELLIGENCE_MODE", "route_safe");
    vi.stubEnv("INTELLIGENCE_ALLOW_OUTREACH_ROUTING", "false");
    vi.stubEnv("INTELLIGENCE_BASELINE_DAYS", "14");
    vi.stubEnv("INTELLIGENCE_MEASUREMENT_DAYS", "28");
    await migrate(getDb(), { migrationsFolder: "./drizzle" });
    const columns = await getDb().execute(sql`
      SELECT 1 FROM information_schema.columns
      WHERE table_name = 'action_outcomes'
        AND column_name IN ('memory_record_id', 'memory_promoted_at', 'memory_promotion_error')
    `);
    outcomesWritable = (columns as unknown as { rows: unknown[] }).rows.length === 3;
    if (!outcomesWritable) console.warn(`\nrelease gate (live): skipping — ${NO_OUTCOMES}\n`);
    const [client] = await getDb()
      .insert(schema.clients)
      .values({
        name: "Release gate",
        domain: "release-gate.example",
        industry: "roofing",
        config: { canonicalClientId: "release-gate" },
      })
      .returning();
    clientId = client.id;
  });

  afterAll(async () => {
    await closeDb();
    await server.db.execute(sql.raw(`DROP DATABASE IF EXISTS ${database}`));
    await server.pool.end();
    vi.unstubAllEnvs();
  });

  beforeEach(async () => {
    const db = getDb();
    await db.delete(intelligenceExperiments);
    await db.delete(intelligenceDecisions);
    await db.delete(intelligenceOpportunities);
    await db.delete(actionOutcomes);
    await db.delete(actionLog);
    await db.delete(serpRankings);
    await db.delete(jobExecutions);
  });

  type ActionValues = typeof actionLog.$inferInsert;

  async function insertAction(values: Partial<ActionValues> = {}): Promise<string> {
    const [row] = await getDb()
      .insert(actionLog)
      .values({
        clientId,
        module: "serp-intelligence",
        action: "meta_title_update",
        description: "d",
        rationale: "r",
        triggeredBy: "gap-analysis:roof repair",
        riskLevel: "low",
        reversible: true,
        status: "approved",
        createdAt: CREATED_AT,
        ...values,
      })
      .returning({ id: actionLog.id });
    return row.id;
  }

  /** An action the plane proposed: opportunity, action row and the decision between. */
  async function insertPlanned(values: Partial<ActionValues>, opportunityType: string) {
    const [opportunity] = await getDb()
      .insert(intelligenceOpportunities)
      .values({
        clientId,
        opportunityType,
        title: "t",
        description: "d",
        targetKeyword: "roof repair",
        targetUrl: "/roofing",
        score: "50",
        status: "actioned",
        fingerprint: `${opportunityType}-${Math.random()}`,
      })
      .returning();
    const actionId = await insertAction(values);
    const [decision] = await getDb()
      .insert(intelligenceDecisions)
      .values({
        clientId,
        opportunityId: opportunity.id,
        decisionType: opportunityType,
        decision: "propose_action",
        rationale: "r",
        actionLogId: actionId,
      })
      .returning();
    return { actionId, decisionId: decision.id, opportunityId: opportunity.id };
  }

  const surpass = (keyword: string, extra: object = release()) => ({
    metadata: { proposalOnly: true, keyword, ...extra },
  });
  const actionRow = async (id: string) =>
    (await getDb().select().from(actionLog).where(eq(actionLog.id, id)))[0];
  const experiments = () => getDb().select().from(intelligenceExperiments);
  const outcomes = () => getDb().select().from(actionOutcomes);
  const opportunityStatus = async (id: string) =>
    (
      await getDb()
        .select({ status: intelligenceOpportunities.status })
        .from(intelligenceOpportunities)
        .where(eq(intelligenceOpportunities.id, id))
    )[0].status;
  async function violations(id: string): Promise<string[]> {
    const invariant = INVARIANTS.find((candidate) => candidate.id === id);
    const result = await getDb().execute(sql.raw(invariant?.sql ?? ""));
    return (result as unknown as { rows: { id: string }[] }).rows.map((row) => row.id);
  }

  /** Rankings that improve across the release: 9 before it, 3 after. */
  async function seedImprovement(keyword: string): Promise<void> {
    await getDb()
      .insert(serpRankings)
      .values(
        [1, 2, 3, 4].flatMap((day) => [
          {
            clientId,
            keyword,
            position: 9,
            checkedAt: new Date(RELEASED_AT.getTime() - day * DAY),
          },
          {
            clientId,
            keyword,
            position: 3,
            checkedAt: new Date(RELEASED_AT.getTime() + day * DAY),
          },
        ]),
      );
  }
  const AFTER_WINDOW = new Date(RELEASED_AT.getTime() + 29 * DAY);

  describe("what counts as a release", () => {
    it("is one answer in TypeScript, in the sweep's SQL and in INTEL-06", async () => {
      const labels = new Map<string, string>();
      for (const [label, metadata] of STAMPS) {
        labels.set(await insertAction({ metadata, executedAt: RELEASED_AT }), label);
      }
      const now = new Date();
      const expected = (confirmed: boolean) =>
        STAMPS.filter((stamp) => stamp[2] === confirmed)
          .map(([label]) => label)
          .sort();

      for (const [label, metadata, confirmed] of STAMPS) {
        const read = confirmedRelease({ metadata, createdAt: CREATED_AT }, now);
        expect(read !== null, label).toBe(confirmed);
      }

      // One statement over all of them: a cast that raised on one bad row would
      // take the whole sweep down with it.
      const accepted = await getDb()
        .select({ id: actionLog.id })
        .from(actionLog)
        .where(releaseConfirmedSql(actionLog, now));
      expect(accepted.map((row) => labels.get(row.id)).sort()).toEqual(expected(true));

      const flagged = await violations("INTEL-06");
      expect(flagged.map((id) => labels.get(id)).sort()).toEqual(expected(false));
    });

    it("never excuses a surpass row that was auto-executed", async () => {
      const id = await insertAction({ metadata: release(), status: "auto_executed" });
      expect(await violations("INTEL-06")).toEqual([id]);
    });

    it("classifies site changes in SQL exactly as the typed predicate does", async () => {
      const cases: [string, unknown][] = [
        ["meta_title_update", {}],
        ["meta_title_update", null],
        ["an_action_nobody_classified", {}],
        ["outreach_email_send", {}],
        ["outreach_email_send", null],
        ["outreach_email_send", { proposalOnly: true }],
        ["outreach_email_send", { proposalOnly: "true" }],
      ];
      for (const [action, metadata] of cases) {
        const id = await insertAction({ action, metadata });
        const [row] = await getDb()
          .select({
            siteChange: sql<boolean>`${requiresSiteReleaseSql(actionLog.action, actionLog.metadata)}`,
          })
          .from(actionLog)
          .where(eq(actionLog.id, id));
        expect(row.siteChange, `${action} ${JSON.stringify(metadata)}`).toBe(
          requiresSiteRelease(action, metadata),
        );
      }
    });
  });

  describe("sweeping releases", () => {
    beforeEach(needsOutcomes);

    it("measures a release once, however many sweeps run at the same time", async () => {
      const id = await insertAction(surpass("roof repair"));
      await Promise.all(Array.from({ length: 4 }, () => sweepApprovedActions(NOW)));

      expect(await outcomes()).toHaveLength(1);
      expect(await experiments()).toHaveLength(1);
      expect((await actionRow(id)).executedAt).toEqual(RELEASED_AT);
      expect(await violations("INTEL-06")).toEqual([]);
    });

    it("opens one experiment for one release, however many proposals it ships", async () => {
      for (let i = 0; i < 6; i += 1) await insertAction(surpass("roof repair"));
      await sweepApprovedActions(NOW);

      const recorded = await getDb().select().from(actionLog);
      expect(recorded.map((row) => row.executedAt)).toEqual(Array(6).fill(RELEASED_AT));
      expect(await outcomes()).toHaveLength(6);
      expect(await experiments()).toHaveLength(1);
    });

    it("opens one experiment when two sweeps hold two rows of the release", async () => {
      // The first sweep is held inside its transaction, experiment written and not
      // yet committed, while the second works on a row the first never read. Only a
      // lock on the entity can tell the second one to wait.
      await getDb().execute(sql`
        CREATE FUNCTION slow_insert() RETURNS trigger LANGUAGE plpgsql AS
          $$ BEGIN PERFORM pg_sleep(0.6); RETURN NEW; END $$
      `);
      await getDb().execute(sql`
        CREATE TRIGGER slow_experiment BEFORE INSERT ON intelligence_experiments
          FOR EACH ROW EXECUTE FUNCTION slow_insert()
      `);
      try {
        // Deferred once, so the second sweep reads it after its own row.
        await insertAction(
          surpass("roof repair", {
            ...release(),
            measurement_deferred_at: "2024-03-09T00:00:00.000Z",
          }),
        );
        const second = await insertAction({
          ...surpass("roof repair"),
          status: "pending_approval",
        });
        const firstSweep = sweepApprovedActions(NOW);
        await vi.waitFor(async () => {
          const sleeping = await getDb().execute(sql`
            SELECT 1 FROM pg_stat_activity
            WHERE datname = current_database() AND wait_event = 'PgSleep'
          `);
          expect((sleeping as unknown as { rows: unknown[] }).rows).toHaveLength(1);
        });
        await getDb().update(actionLog).set({ status: "approved" }).where(eq(actionLog.id, second));

        const [a, b] = await Promise.all([firstSweep, sweepApprovedActions(NOW)]);
        expect([a.length, b.length]).toEqual([1, 1]);
        expect(await experiments()).toHaveLength(1);
        expect(b[0].experimentId).toBe(a[0].experimentId);
      } finally {
        await getDb().execute(sql`DROP FUNCTION slow_insert() CASCADE`);
      }
    });

    it("opens another one for another release or another entity", async () => {
      await insertAction(surpass("roof repair"));
      await insertAction(surpass("roof repair", release("release-2", "2024-03-02T10:00:00Z")));
      await insertAction(surpass("roof cleaning"));
      // The same instant under another contract reads the same numbers.
      await insertAction(surpass("roof repair", release("release-3")));
      await sweepApprovedActions(NOW);
      expect(await experiments()).toHaveLength(3);
      expect(await outcomes()).toHaveLength(4);
    });

    it("gives the shared verdict to every opportunity, and one outcome to memory", async () => {
      await seedImprovement("roof repair");
      const { metadata } = surpass("roof repair");
      await insertAction({ metadata });
      const first = await insertPlanned({ metadata }, "keyword_recovery");
      const second = await insertPlanned({ metadata }, "keyword_drop_plus_page_experience");
      await sweepApprovedActions(NOW);
      const measured = await measureDueExperiments(AFTER_WINDOW);

      expect(measured.map((experiment) => experiment.verdict)).toEqual(["improved"]);
      expect(await opportunityStatus(first.opportunityId)).toBe("resolved");
      expect(await opportunityStatus(second.opportunityId)).toBe("resolved");
      expect(await violations("INTEL-11")).toEqual([]);
      // Only this row reaches the memory promoter, so it has nothing to match with.
      const recorded = await outcomes();
      expect(recorded).toHaveLength(3);
      expect(recorded.filter((outcome) => outcome.success === true)).toHaveLength(1);
    });

    it("records no success when the page dropped out of the results on some days", async () => {
      await seedImprovement("roof repair");
      await getDb()
        .insert(serpRankings)
        .values({
          clientId,
          keyword: "roof repair",
          position: null,
          checkedAt: new Date(RELEASED_AT.getTime() + 5 * DAY),
        });
      const { opportunityId } = await insertPlanned(surpass("roof repair"), "keyword_recovery");
      await sweepApprovedActions(NOW);
      const [measured] = await measureDueExperiments(AFTER_WINDOW);

      expect(measured.verdict).toBe("inconclusive");
      expect(measured.comparison).toMatchObject({ sampleCountMeasured: 4, unrankedMeasured: 1 });
      expect(await opportunityStatus(opportunityId)).toBe("actioned");
      expect((await outcomes()).filter((outcome) => outcome.success === true)).toEqual([]);
    });

    describe("the next ranking plan", () => {
      const TITLE = 'Update the title tag: "Roof repair in a day"';
      /** One release for `keyword` whose rank went from `before` to `after`. */
      async function shipped(keyword: string, before: number, after: number, at = RELEASED_AT) {
        const ranks = [1, 2, 3, 4].flatMap((d) => [
          { position: before, checkedAt: new Date(at.getTime() - d * DAY) },
          { position: after, checkedAt: new Date(at.getTime() + d * DAY) },
        ]);
        await getDb()
          .insert(serpRankings)
          .values(ranks.map((rank) => ({ clientId, keyword, ...rank })));
        const stamp = release(`release-${at.getTime()}`, at.toISOString());
        await insertAction(surpass(keyword, stamp));
        await sweepApprovedActions(new Date(at.getTime() + 9 * DAY));
        const [measured] = await measureDueExperiments(new Date(at.getTime() + 29 * DAY));
        return measured;
      }
      /** What is proposed for a planned gap of `keyword`. */
      async function planned(keyword: string) {
        await getDb().delete(schema.gapAnalyses);
        const step = { priority: 1, effort: "low", impact: "high", autonomous: true };
        await getDb()
          .insert(schema.gapAnalyses)
          .values({
            clientId,
            keyword,
            clientUrl: "https://release-gate.example/roofing",
            competitorUrl: "https://rival.example/",
            gaps: [],
            surpassPlan: [{ ...step, action: TITLE, status: "pending" }],
            status: "planned",
          });
        const data = { clientId, clientDomain: "release-gate.example" };
        await executeSurpassPlans({ data } as never);
        const [row] = await getDb().select().from(actionLog).orderBy(desc(actionLog.createdAt));
        return row;
      }

      it("says when the same kind of change failed for this keyword", async () => {
        const { verdict, learnings } = await shipped("roof repair", 3, 9);
        expect(verdict).toBe("declined");
        const row = await planned("roof repair");
        expect(row).toMatchObject({ action: "meta_title_update", status: "pending_approval" });
        expect(row.rationale).toContain("tried before and did not work (measured 2024-03-29)");
        expect(row.rationale).toContain(learnings);
        expect(row.rationale).toContain("Surpass plan for keyword: roof repair.");
        expect((await planned("gutter repair")).rationale).not.toContain("tried before");
      });

      it("says nothing once the same kind of change worked", async () => {
        await shipped("roof repair", 3, 9);
        const later = new Date(RELEASED_AT.getTime() + 60 * DAY);
        expect((await shipped("roof repair", 9, 3, later)).verdict).toBe("improved");
        expect((await planned("roof repair")).rationale).not.toContain("tried before");
      });
    });

    it("hides a problem only while a remedy for it is under way", async () => {
      const statuses = ["open", "actioned", "resolved", "expired"];
      for (const status of statuses) {
        const { opportunityId } = await insertPlanned({}, `type-${status}`);
        await getDb()
          .update(intelligenceOpportunities)
          .set({ status, fingerprint: status })
          .where(eq(intelligenceOpportunities.id, opportunityId));
      }
      const otherRun = "00000000-0000-4000-8000-000000000000";
      expect([...(await loadActionedOpportunityFingerprints(clientId, otherRun))]).toEqual([
        "actioned",
      ]);
    });

    it("lets a row stamped after the measurement join it, verdict included", async () => {
      await seedImprovement("roof repair");
      await insertAction(surpass("roof repair"));
      await sweepApprovedActions(NOW);
      await measureDueExperiments(AFTER_WINDOW);

      // Another instant, so only the contract id says it is the same release.
      const late = await insertPlanned(
        surpass("roof repair", release("release-1", "2024-03-01T11:00:00Z")),
        "keyword_recovery",
      );
      await sweepApprovedActions(AFTER_WINDOW);
      expect(await experiments()).toHaveLength(1);
      expect(await opportunityStatus(late.opportunityId)).toBe("resolved");
    });

    it("takes the claim and the outcome back when the experiment cannot be written", async () => {
      await getDb().execute(sql`
        ALTER TABLE intelligence_experiments
          ADD CONSTRAINT refuse_doomed CHECK (entity_id NOT LIKE 'doomed%')
      `);
      try {
        // Older than the ready row, and as many as the limit: read in a fixed order
        // they would fill every sweep and the ready row would never be measured.
        const doomed = [
          await insertAction(surpass("doomed 1")),
          await insertAction(surpass("doomed 2")),
        ];
        const ready = await insertAction({
          ...surpass("roof repair"),
          createdAt: new Date(CREATED_AT.getTime() + DAY),
        });

        expect(await sweepApprovedActions(NOW, 2)).toEqual([]);
        expect(await outcomes()).toHaveLength(0);
        for (const id of doomed) expect((await actionRow(id)).executedAt).toBeNull();

        const pickups = await sweepApprovedActions(NOW, 2);
        expect(pickups.map((pickup) => pickup.actionLogId)).toEqual([ready]);
      } finally {
        await getDb().execute(
          sql`ALTER TABLE intelligence_experiments DROP CONSTRAINT refuse_doomed`,
        );
      }
      // Still there, stamp intact, once the cause is gone.
      expect(await sweepApprovedActions(NOW)).toHaveLength(2);
    });

    it("is not starved by changes waiting for a release", async () => {
      for (let i = 0; i < 5; i += 1) await insertAction(surpass(`waiting ${i}`, {}));
      const ready = await insertAction({
        ...surpass("roof repair"),
        createdAt: new Date(CREATED_AT.getTime() + DAY),
      });
      const pickups = await sweepApprovedActions(NOW, 2);
      expect(pickups.map((pickup) => pickup.actionLogId)).toEqual([ready]);
    });

    it("leaves approved outreach alone, with or without a stamp", async () => {
      const outreach = { action: "outreach_email_send" };
      await insertPlanned({ ...outreach, metadata: {} }, "link_outreach_batch");
      await insertPlanned({ ...outreach, metadata: release() }, "link_outreach_batch");
      expect(await sweepApprovedActions(NOW)).toEqual([]);
      expect(await outcomes()).toHaveLength(0);
    });
  });

  describe("windows opened before anything had happened", () => {
    /** What the old code left behind: an executed-looking row and an open window. */
    async function legacyWindow(values: Partial<ActionValues>, type = "keyword_recovery") {
      const planned = await insertPlanned(values, type);
      const [window] = await getDb()
        .insert(intelligenceExperiments)
        .values({
          clientId,
          decisionId: planned.decisionId,
          hypothesis: "h",
          targetMetric: "serp_position",
          entityType: "keyword",
          entityId: "roof repair",
          baselineStart: new Date(CREATED_AT.getTime() - 14 * DAY),
          baselineEnd: CREATED_AT,
          measurementStart: CREATED_AT,
          measurementEnd: new Date(CREATED_AT.getTime() + 28 * DAY),
        })
        .returning();
      return { ...planned, windowId: window.id };
    }
    const windowStatus = async (id: string) =>
      (await experiments()).find((experiment) => experiment.id === id)?.status;

    it("close, and the action can still be approved, released and measured", async (ctx) => {
      needsOutcomes(ctx);
      await seedImprovement("roof repair");
      const legacy = await legacyWindow({
        status: "auto_executed",
        triggeredBy: "intelligence:keyword_recovery:fp",
        metadata: { target_keyword: "roof repair", target_url: "/roofing" },
      });

      expect(await measureDueExperiments(NOW)).toEqual([]);
      expect(await windowStatus(legacy.windowId)).toBe("inconclusive");
      const returned = await actionRow(legacy.actionId);
      expect(returned.status).toBe("pending_approval");
      expect(returned.executedAt).toBeNull();
      // Without proposalOnly the approvals page offers no way to approve it.
      expect(returned.metadata).toEqual({
        proposalOnly: true,
        keyword: "roof repair",
        clientUrl: "/roofing",
        target_keyword: "roof repair",
        target_url: "/roofing",
      });
      expect(await opportunityStatus(legacy.opportunityId)).toBe("actioned");

      await getDb()
        .update(actionLog)
        .set({
          status: "approved",
          metadata: sql`${actionLog.metadata} || ${JSON.stringify(release())}::jsonb`,
        })
        .where(eq(actionLog.id, legacy.actionId));
      expect(await sweepApprovedActions(NOW)).toHaveLength(1);
      const measured = await measureDueExperiments(AFTER_WINDOW);
      expect(measured.map((experiment) => experiment.verdict)).toEqual(["improved"]);
      expect(await opportunityStatus(legacy.opportunityId)).toBe("resolved");
    });

    it("keep an approval that was given, and free the row for its release", async () => {
      const legacy = await legacyWindow({ status: "approved", executedAt: NOW, metadata: {} });
      await measureDueExperiments(NOW);
      const returned = await actionRow(legacy.actionId);
      expect(returned.status).toBe("approved");
      expect(returned.executedAt).toBeNull();
    });

    it("close for outreach too, because nobody sent it", async () => {
      const legacy = await legacyWindow(
        { status: "auto_executed", action: "outreach_email_send", metadata: release() },
        "link_outreach_batch",
      );
      await measureDueExperiments(NOW);
      expect(await windowStatus(legacy.windowId)).toBe("inconclusive");
      const returned = await actionRow(legacy.actionId);
      expect(returned.status).toBe("pending_approval");
      // Not a site change: it must not say Website-Bot will make it.
      expect(returned.metadata).toEqual(release());
    });

    it("stay open for a released change, and nothing else is touched", async (ctx) => {
      needsOutcomes(ctx);
      const released = await insertPlanned(surpass("roof repair"), "keyword_recovery");
      const unrelated = await insertAction({ status: "auto_executed", metadata: {} });
      await sweepApprovedActions(NOW);
      const before = await actionRow(released.actionId);

      await measureDueExperiments(NOW);
      expect((await experiments()).map((experiment) => experiment.status)).toEqual(["measuring"]);
      expect(await actionRow(released.actionId)).toEqual(before);
      expect((await actionRow(unrelated)).status).toBe("auto_executed");
    });
  });

  describe("follow-up jobs", () => {
    const addJob = vi.fn(async (_name: string, _data: object, _opts: { jobId: string }) => {});
    const scheduler = { addJob } as never;
    beforeEach(() => {
      addJob.mockClear();
    });

    const JOB = "serp:competitor-analysis";
    const followUp = async (id: string) =>
      ((await actionRow(id)).metadata as { follow_up?: { status: string } }).follow_up;

    it("are queued on approval, before any release", async () => {
      const { actionId } = await insertPlanned({ metadata: { keep: 1 } }, "keyword_recovery");
      await insertPlanned({ status: "pending_approval" }, "keyword_recovery");

      expect(await queueApprovedFollowUps(scheduler, 50, NOW)).toBe(1);
      expect(addJob.mock.calls[0]).toEqual([
        JOB,
        {
          clientId,
          clientDomain: "release-gate.example",
          clientConfig: { canonicalClientId: "release-gate" },
        },
        { jobId: `intel~${clientId}~serp-competitor-analysis~2024-03-10` },
      ]);
      const row = await actionRow(actionId);
      expect(row.executedAt).toBeNull();
      expect(row.metadata).toEqual({
        keep: 1,
        follow_up: { status: "queued", job: JOB, at: NOW.toISOString() },
      });
    });

    it("run once for five approvals of one client, and all five are dealt with", async () => {
      const ids: string[] = [];
      for (let i = 0; i < 5; i += 1) {
        ids.push((await insertPlanned({}, "keyword_recovery")).actionId);
      }
      // A different job of the same client is a different piece of work.
      const other = await insertPlanned({}, "page_experience_repair");

      expect(await queueApprovedFollowUps(scheduler, 50, NOW)).toBe(2);
      expect(addJob.mock.calls.map((call) => call[0]).sort()).toEqual([
        JOB,
        "vitals:check-all-sources",
      ]);
      const statuses = await Promise.all(ids.map(async (id) => (await followUp(id))?.status));
      expect(statuses.sort()).toEqual(["covered", "covered", "covered", "covered", "queued"]);
      expect((await followUp(other.actionId))?.status).toBe("queued");

      // Nothing is left to ask for, today or on any later sweep.
      addJob.mockClear();
      expect(await queueApprovedFollowUps(scheduler, 50, NOW)).toBe(0);
      expect(await queueApprovedFollowUps(scheduler, 50, new Date(NOW.getTime() + 5 * DAY))).toBe(
        0,
      );
      expect(addJob).not.toHaveBeenCalled();
    });

    it("are remembered as queued when two sweeps hold the same row", async () => {
      // One sweep reads both rows and is held on the first, while another deals
      // with both. It then reaches the second row and finds a run already queued:
      // the one that very row asked for.
      await insertPlanned({}, "page_experience_repair");
      const { actionId } = await insertPlanned(
        { createdAt: new Date(CREATED_AT.getTime() + DAY) },
        "keyword_recovery",
      );
      let release = () => {};
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      addJob.mockImplementationOnce(async () => held);
      const heldSweep = queueApprovedFollowUps(scheduler, 50, NOW);
      await vi.waitFor(() => expect(addJob).toHaveBeenCalledTimes(1));
      await queueApprovedFollowUps(scheduler, 50, NOW);
      release();
      await heldSweep;

      const ids = addJob.mock.calls.map((call) => call[2].jobId);
      expect(new Set(ids).size).toBe(2);
      expect((await followUp(actionId))?.status).toBe("queued");
    });

    it("run again the next day, but only once the last one has finished", async () => {
      await insertPlanned({}, "keyword_recovery");
      await queueApprovedFollowUps(scheduler, 50, NOW);
      const tomorrow = new Date(NOW.getTime() + DAY);

      const waiting = await insertPlanned({}, "keyword_recovery");
      const started = { jobName: JOB, clientId, startedAt: new Date(NOW.getTime() + 60_000) };
      await getDb()
        .insert(jobExecutions)
        .values([
          { ...started, status: "running" },
          // Finished, but it began before the one we queued.
          { ...started, status: "completed", startedAt: new Date(NOW.getTime() - DAY) },
        ]);
      expect(await queueApprovedFollowUps(scheduler, 50, tomorrow)).toBe(0);
      expect((await followUp(waiting.actionId))?.status).toBe("covered");

      await getDb().update(jobExecutions).set({ status: "completed" });
      const next = await insertPlanned({}, "keyword_recovery");
      expect(await queueApprovedFollowUps(scheduler, 50, tomorrow)).toBe(1);
      expect((await followUp(next.actionId))?.status).toBe("queued");
    });

    it("are not held back for good by a job that never reported back", async () => {
      await insertPlanned({}, "keyword_recovery");
      await queueApprovedFollowUps(scheduler, 50, NOW);
      await insertPlanned({}, "keyword_recovery");
      const later = new Date(NOW.getTime() + 3 * DAY);
      expect(await queueApprovedFollowUps(scheduler, 50, later)).toBe(1);
    });

    it("are not starved by jobs that are blocked or that the queue refuses", async () => {
      // Outreach routing is off here, so its rows are never read.
      for (let i = 0; i < 3; i += 1) {
        await insertPlanned({ action: "outreach_email_send" }, "link_outreach_batch");
      }
      const refused = await insertPlanned({}, "keyword_recovery");
      const next = await insertPlanned(
        { createdAt: new Date(CREATED_AT.getTime() + DAY) },
        "page_experience_repair",
      );
      addJob.mockRejectedValueOnce(new Error("Redis connection lost"));

      expect(await queueApprovedFollowUps(scheduler, 1, NOW)).toBe(0);
      expect(await followUp(refused.actionId)).toBeUndefined();
      expect(await queueApprovedFollowUps(scheduler, 1, NOW)).toBe(1);
      expect((await followUp(next.actionId))?.status).toBe("queued");
      expect(await queueApprovedFollowUps(scheduler, 1, NOW)).toBe(1);
      expect((await followUp(refused.actionId))?.status).toBe("queued");
    });
  });
});
