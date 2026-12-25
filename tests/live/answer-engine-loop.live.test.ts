/* L9_META
 * layer: test
 * role: live_integration_test
 * status: active
 */

/**
 * The answer-engine loop on real Postgres: an un-cited question, its proposal, the
 * release that ships it (ADR-0014).
 *
 * What is under test is what only the database decides: which stored checks count as
 * evidence, that two runs at once propose a page once, that drafts and proposal land
 * together, and that no query reads another client's rows. No engine and no LLM is
 * called.
 *
 * The sweep and the attribution pass work across every tenant, so this file makes a
 * database of its own, as `improvement-loop.live.test.ts` does.
 */

import { assertImprovementProposalV1 } from "@quantum-l9/bot-interop";
import { eq, sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { closeDb, getDb, schema } from "../../src/core/database/index.js";
import { sweepApprovedActions } from "../../src/intelligence/lifecycle.js";
import { measureDueExperiments } from "../../src/intelligence/outcome-attributor.js";
import {
  buildImprovementProposal,
  listReleaseCandidates,
} from "../../src/intelligence/release-candidates.js";
import { CITATION_RUN_JOB } from "../../src/modules/aeo-geo/citation-run-store.js";
import { latestObservations, recordFaqProposal } from "../../src/modules/aeo-geo/faq-proposal.js";
import { connect, DATABASE_URL, liveServicesUnavailable } from "./services.js";

const skip = await liveServicesUnavailable();

const { actionLog, actionOutcomes, aeoCitations, clients, faqOptimizations } = schema;
const { intelligenceExperiments, jobExecutions } = schema;

const DAY = 86_400_000;
const RELEASED = new Date("2026-11-10T10:00:00.000Z");
const day = (offset: number) => new Date(RELEASED.getTime() + offset * DAY);

describe.skipIf(skip)("the answer-engine loop on real Postgres", () => {
  const database = `answer_engine_loop_${Date.now()}`;
  let server: ReturnType<typeof connect>;
  let acme: string;
  let other: string;

  beforeAll(async () => {
    server = connect();
    await server.db.execute(sql.raw(`CREATE DATABASE ${database}`));
    const url = new URL(DATABASE_URL);
    url.pathname = `/${database}`;
    vi.stubEnv("DATABASE_URL", url.toString());
    vi.stubEnv("L9_MEMORY_MODE", "disabled");
    vi.stubEnv("INTELLIGENCE_BASELINE_DAYS", "14");
    vi.stubEnv("INTELLIGENCE_MEASUREMENT_DAYS", "28");
    await migrate(getDb(), { migrationsFolder: "./drizzle" });
  });

  afterAll(async () => {
    await closeDb();
    await server.db.execute(sql.raw(`DROP DATABASE IF EXISTS ${database}`));
    await server.pool.end();
    vi.unstubAllEnvs();
  });

  const addClient = async (domain: string) => {
    const [row] = await getDb()
      .insert(clients)
      .values({ name: domain, domain, industry: "roofing", config: { canonicalClientId: domain } })
      .returning({ id: clients.id });
    return row.id;
  };
  const checkOn = (
    clientId: string,
    checkedAt: Date,
    query: string,
    cited: boolean,
    competitorCited: string | null = null,
  ) =>
    getDb()
      .insert(aeoCitations)
      .values({ clientId, query, platform: "perplexity", cited, competitorCited, checkedAt });
  const firstRunOn = (clientId: string, startedAt: Date) =>
    getDb()
      .insert(jobExecutions)
      .values({ clientId, jobName: CITATION_RUN_JOB, status: "completed", startedAt });

  beforeEach(async () => {
    const db = getDb();
    for (const table of [
      intelligenceExperiments,
      actionOutcomes,
      actionLog,
      faqOptimizations,
      aeoCitations,
      jobExecutions,
      clients,
    ]) {
      await db.delete(table);
    }
    acme = await addClient("acme.example");
    other = await addClient("other.example");
  });

  const DRAFTS = [
    {
      question: "How long does a roof repair take?",
      answer: "Acme repairs most roofs in a visit.",
    },
  ];
  const input = async (clientId: string, domain: string, now: Date) => ({
    clientId,
    routeId: "roofing",
    pageUrl: `https://${domain}/roofing`,
    platform: "perplexity",
    drafts: DRAFTS,
    observations: (await latestObservations(clientId, "perplexity", now)).filter((c) => !c.cited),
  });
  const queriesOf = async (clientId: string, now: Date) =>
    (await latestObservations(clientId, "perplexity", now))
      .map(({ query, cited }) => `${query} ${cited ? "cited" : "not cited"}`)
      .sort();

  describe("which stored checks are evidence", () => {
    it("the newest of each query, in the window, since the client's first recorded run", async () => {
      await firstRunOn(acme, day(-40));
      await checkOn(acme, day(-41), "before the first run", false);
      await checkOn(acme, day(-35), "too old", false);
      await checkOn(acme, day(-10), "cited since", false);
      await checkOn(acme, day(-3), "cited since", true);
      await checkOn(acme, day(-10), "lost since", true);
      await checkOn(acme, day(-3), "lost since", false);
      expect(await queriesOf(acme, RELEASED)).toEqual([
        "cited since cited",
        "lost since not cited",
      ]);
    });

    it("none, for a client no run was ever recorded for", async () => {
      await checkOn(acme, day(-1), "q", false);
      await firstRunOn(other, day(-40));
      expect(await queriesOf(acme, RELEASED)).toEqual([]);
    });

    it("never another client's", async () => {
      await firstRunOn(acme, day(-40));
      await firstRunOn(other, day(-40));
      await checkOn(other, day(-1), "theirs", false);
      expect(await queriesOf(acme, RELEASED)).toEqual([]);
      expect(await queriesOf(other, RELEASED)).toEqual(["theirs not cited"]);
    });
  });

  describe("proposing a page", () => {
    beforeEach(async () => {
      for (const client of [acme, other]) {
        await firstRunOn(client, day(-40));
        await checkOn(client, day(-1), "roof repair time?", false);
      }
    });

    it("happens once when two runs reach it at the same moment, and once per client", async () => {
      const mine = await input(acme, "acme.example", RELEASED);
      const ids = await Promise.all([1, 2, 3].map(() => recordFaqProposal(mine)));
      expect(ids.filter(Boolean)).toHaveLength(1);
      expect(await recordFaqProposal(await input(other, "other.example", RELEASED))).not.toBeNull();
      const rows = await getDb().select().from(actionLog);
      expect(rows.map((row) => row.clientId).sort()).toEqual([acme, other].sort());
      expect(rows.every((row) => row.status === "pending_approval")).toBe(true);
      expect(await getDb().select().from(faqOptimizations)).toHaveLength(2);
    });

    it("waits while a proposal is pending or accepted, and may happen again once it is not", async () => {
      const mine = await input(acme, "acme.example", RELEASED);
      const id = await recordFaqProposal(mine);
      if (!id) throw new Error("not recorded");
      const set = (values: Partial<typeof actionLog.$inferInsert>) =>
        getDb().update(actionLog).set(values).where(eq(actionLog.id, id));
      expect(await recordFaqProposal(mine)).toBeNull();
      await set({ status: "approved" });
      expect(await recordFaqProposal(mine)).toBeNull();
      await set({ executedAt: RELEASED });
      expect(await recordFaqProposal(mine)).not.toBeNull();
    });

    it("leaves neither row when one of them is refused", async () => {
      const mine = await input(acme, "acme.example", RELEASED);
      // No such client: the first insert that names it is refused.
      await expect(
        recordFaqProposal({ ...mine, clientId: "00000000-0000-4000-8000-000000000000" }),
      ).rejects.toThrow();
      expect(await getDb().select().from(faqOptimizations)).toEqual([]);
      expect(await getDb().select().from(actionLog)).toEqual([]);
    });
  });

  describe("from acceptance to release", () => {
    /** Accept the proposal, ship it on RELEASED, and close its window. */
    async function shipAndMeasure() {
      const id = await recordFaqProposal(await input(acme, "acme.example", RELEASED));
      if (!id) throw new Error("not recorded");
      const approved = { status: "approved", approvedBy: "operator", approvedAt: day(-1) };
      await getDb()
        .update(actionLog)
        .set({ ...approved, createdAt: day(-2) })
        .where(eq(actionLog.id, id));

      const [row, ...rest] = await listReleaseCandidates([acme], 10);
      expect(rest).toEqual([]);
      const proposal = buildImprovementProposal(row, "acme.example");
      assertImprovementProposalV1(proposal);

      const release = { contractId: "acme:build-1", releasedAt: RELEASED.toISOString() };
      await getDb()
        .update(actionLog)
        .set({ metadata: sql`${actionLog.metadata} || ${JSON.stringify({ release })}::jsonb` })
        .where(eq(actionLog.id, id));
      expect(await sweepApprovedActions(day(1))).toHaveLength(1);
      await measureDueExperiments(day(29));
      return { proposal, experiments: await getDb().select().from(intelligenceExperiments) };
    }
    it("names the checks it rests on, ships, and gets no verdict from another metric", async () => {
      await firstRunOn(acme, day(-14));
      for (const at of [-13, -6]) await checkOn(acme, day(at), "roof repair time?", false);
      // Another client's checks are not its evidence.
      await firstRunOn(other, day(-14));
      await checkOn(other, day(-1), "roof repair time?", false);

      const { proposal, experiments } = await shipAndMeasure();
      expect(proposal.target).toEqual({ page: "/roofing" });
      expect(proposal.untrusted_text.proposed_value).toBe(
        "Q: How long does a roof repair take?\nA: Acme repairs most roofs in a visit.",
      );
      const checks = await getDb().select().from(aeoCitations);
      const newest = checks.find((c) => c.clientId === acme && +c.checkedAt === +day(-6));
      expect(proposal.evidence_refs).toEqual([
        { kind: "answer_engine_observation", id: newest?.id, observed_at: day(-6).toISOString() },
      ]);
      expect(experiments).toEqual([]);
      expect(await getDb().select().from(actionOutcomes)).toEqual([
        expect.objectContaining({ measuredAt: null, success: null }),
      ]);
    });
  });
});
