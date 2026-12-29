/* L9_META
 * layer: test
 * role: live_integration_test
 * status: active
 */

/**
 * The improvement loop on real Postgres: list, import, release, stamp, measure,
 * withdraw (ADR-0022).
 *
 * The real routes run against the real tables. What is under test is what only the
 * database can decide: that the client row and its stamps land together, that two
 * releases cannot both claim a proposal, that listing writes nothing, and that no
 * query reaches another client's rows. GitHub and the queue stay doubles.
 *
 * The sweep and the attribution pass work across every tenant, so this file makes
 * a database of its own, as `release-gate.live.test.ts` does.
 */

import formBody from "@fastify/formbody";
import {
  assertImprovementProposalV1,
  BOT_INTEROP_CONTRACT_DIGEST,
  type ImprovementProposalV1,
  type ImprovementResult,
  validateSeoBotRegistrationAck,
} from "@quantum-l9/bot-interop";
import { eq, type SQL, sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import Fastify, { type FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { INVARIANTS } from "../../scripts/intelligence/verify-invariants.js";
import { registerClientRoutes } from "../../src/api/clients/register.js";
import { registerDashboard } from "../../src/api/dashboard.js";
import { registerImprovementProposalRoutes } from "../../src/api/improvement-proposals.js";
import { _resetRateLimiter, registerApiSecurity } from "../../src/api/security.js";
import { closeDb, getDb, schema } from "../../src/core/database/index.js";
import { sweepApprovedActions } from "../../src/intelligence/lifecycle.js";
import { measureDueExperiments } from "../../src/intelligence/outcome-attributor.js";
import { withdrawRelease } from "../../src/intelligence/release-withdrawal.js";
import { runClientTriage } from "../../src/intelligence/runner.js";
import { githubFetch, sealedHandoff } from "../api/fixtures/website-handoff.js";
import { connect, DATABASE_URL, liveServicesUnavailable } from "./services.js";

vi.mock("../../src/llm/index.js", () => ({
  getLlmPort: () => ({ initClient: async () => undefined }),
}));

const skip = await liveServicesUnavailable();

const { actionLog, actionOutcomes, clients, intelligenceExperiments } = schema;
const { pageEngagement, serpRankings, webVitals } = schema;

const KEY = "machine-key";
const REPO = "Quantum-L9/loop-site";
const DAY = 86_400_000;
const NOW = new Date("2026-12-20T12:00:00.000Z");
const CREATED = new Date("2026-12-10T09:00:00.000Z");
const ACCEPTED = new Date("2026-12-11T09:00:00.000Z");
const T1 = "2026-12-12T10:00:00.000Z";
const T2 = "2026-12-13T10:00:00.000Z";
const T3 = "2026-12-14T10:00:00.000Z";
const digest = (character: string) => character.repeat(64);

type ActionValues = typeof actionLog.$inferInsert;

describe.skipIf(skip)("the improvement loop on real Postgres", () => {
  const database = `improvement_loop_${Date.now()}`;
  let server: ReturnType<typeof connect>;
  let app: FastifyInstance;
  let github: typeof fetch;
  let acme: string;
  let other: string;
  let queued: Array<{ job: string; clientId: unknown; clientDomain: unknown }> = [];

  beforeAll(async () => {
    server = connect();
    await server.db.execute(sql.raw(`CREATE DATABASE ${database}`));
    const url = new URL(DATABASE_URL);
    url.pathname = `/${database}`;
    vi.stubEnv("DATABASE_URL", url.toString());
    vi.stubEnv("L9_MEMORY_MODE", "disabled");
    vi.stubEnv("SEO_BOT_API_KEY", KEY);
    vi.stubEnv("OPERATOR_API_KEY", "operator-key");
    vi.stubEnv("INTELLIGENCE_MODE", "recommend");
    vi.stubEnv("INTELLIGENCE_BASELINE_DAYS", "14");
    vi.stubEnv("INTELLIGENCE_MEASUREMENT_DAYS", "28");
    await migrate(getDb(), { migrationsFolder: "./drizzle" });

    app = Fastify();
    await app.register(formBody);
    registerApiSecurity(app);
    await registerDashboard(app);
    await registerImprovementProposalRoutes(app, { now: () => NOW });
    await registerClientRoutes(app, {
      fetchImpl: (input, init) => github(input, init),
      env: {
        SEO_BOT_API_KEY: KEY,
        SITE_CREDENTIAL_ENV_NAMES: "CLIENT_GITHUB_TOKEN",
        CLIENT_GITHUB_TOKEN: "token",
      } as NodeJS.ProcessEnv,
      enqueueJob: async (job, { clientId, clientDomain }) => {
        queued.push({ job, clientId, clientDomain });
      },
      now: () => NOW,
    });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
    await closeDb();
    await server.db.execute(sql.raw(`DROP DATABASE IF EXISTS ${database}`));
    await server.pool.end();
    vi.unstubAllEnvs();
  });

  const addClient = async (domain: string, canonicalClientId: string, config = {}) => {
    const [row] = await getDb()
      .insert(clients)
      .values({
        name: domain,
        domain,
        industry: "roofing",
        config: { canonicalClientId, ...config },
      })
      .returning({ id: clients.id });
    return row.id;
  };

  beforeEach(async () => {
    _resetRateLimiter();
    github = githubFetch(REPO);
    const db = getDb();
    await db.delete(intelligenceExperiments);
    await db.delete(actionOutcomes);
    await db.delete(schema.intelligenceDecisions);
    await db.delete(schema.intelligenceOpportunities);
    await db.delete(schema.intelligenceSignals);
    await db.delete(schema.intelligenceRuns);
    await db.delete(actionLog);
    await db.delete(serpRankings);
    await db.delete(pageEngagement);
    await db.delete(webVitals);
    await db.delete(clients);
    acme = await addClient("acme.example", "acme");
    other = await addClient("other.example", "other");
  });

  // ─── Helpers ───────────────────────────────────────────────────────────────

  /** An accepted surpass proposal for /roofing, unless the values say otherwise. */
  async function propose(
    values: Partial<ActionValues> = {},
    metadata: Record<string, unknown> = {},
  ): Promise<string> {
    const [row] = await getDb()
      .insert(actionLog)
      .values({
        clientId: acme,
        module: "serp-intelligence",
        action: "meta_title_update",
        description: "Update the title",
        rationale: "Rank higher",
        triggeredBy: "gap-analysis:roof repair",
        riskLevel: "low",
        reversible: true,
        status: "approved",
        approvedBy: "operator-dashboard",
        approvedAt: ACCEPTED,
        createdAt: CREATED,
        metadata: {
          proposalOnly: true,
          keyword: "roof repair",
          // A row of another site names its page by path: this URL is acme's.
          clientUrl: values.clientId ? "/roofing/" : "https://acme.example/roofing/",
          proposedValue: "Best roofer",
          ...metadata,
        },
        ...values,
      })
      .returning({ id: actionLog.id });
    return row.id;
  }

  const rowOf = async (id: string) => {
    const [row] = await getDb().select().from(actionLog).where(eq(actionLog.id, id));
    return { ...row, metadata: row.metadata as Record<string, unknown> };
  };
  const configOf = async (domain = "acme.example") => {
    const [row] = await getDb().select().from(clients).where(eq(clients.domain, domain));
    return { ...row, config: row.config as Record<string, unknown> };
  };

  const list = (query: string, headers: Record<string, string> = {}) =>
    app.inject({
      method: "GET",
      url: `/api/build-intelligence/improvement-proposals?${query}`,
      headers: { authorization: `Bearer ${KEY}`, ...headers },
    });
  async function importRefs(ids: string[], clientId = "acme") {
    const res = await list(`client_id=${clientId}&limit=100`);
    const proposals: ImprovementProposalV1[] = res.json().proposals;
    return ids.map((id) => {
      const found = proposals.find((proposal) => proposal.proposal_id === id);
      if (!found) throw new Error(`${id} is not listed`);
      return { proposal_id: id, payload_digest: found.integrity.payload_digest };
    });
  }

  interface Release {
    build: string;
    readyAt: string;
    refs?: Array<{ proposal_id: string; payload_digest: string }>;
    target?: "production" | "preview";
    pages?: Record<string, string>;
    domain?: string;
    clientId?: string;
    repo?: string;
    emittedAt?: string;
    analytics?: Record<string, unknown>;
  }
  const PAGES = { "/": digest("a"), "/roofing": digest("b") };
  const handoff = (release: Release) => {
    const contractId = `${release.clientId ?? "acme"}:${release.build}:${"a".repeat(40)}`;
    return sealedHandoff({
      clientId: release.clientId ?? "acme",
      domain: release.domain ?? "acme.example",
      name: "Acme",
      industry: "roofing",
      state: "TX",
      keyword: "roof repair",
      repo: release.repo ?? REPO,
      deploymentUrl: "https://acme.example",
      emittedAt: release.emittedAt ?? release.readyAt,
      extra: {
        contract_id: contractId,
        release: {
          target: release.target ?? "production",
          ready_at: release.readyAt,
          content_digest_schema: "l9.route-content-digest/v1",
          routes: Object.entries(release.pages ?? PAGES).map(([path, content_digest]) => ({
            path,
            content_digest,
          })),
        },
        ...(release.refs ? { improvement_refs: release.refs } : {}),
        ...(release.analytics ? { analytics: release.analytics } : {}),
      },
    });
  };
  let caller = 0;
  const register = (payload: object) => {
    caller += 1;
    return app
      .inject({
        method: "POST",
        url: "/api/clients/register",
        payload,
        headers: { authorization: `Bearer ${KEY}` },
        remoteAddress: `10.8.${Math.floor(caller / 250)}.${caller % 250}`,
      })
      .then((res) => res);
  };
  const outcomes = (res: { json: () => { improvements?: ImprovementResult[] } }) =>
    (res.json().improvements ?? []).map((result) =>
      result.detail ? `${result.outcome} (${result.detail})` : result.outcome,
    );
  const press = (path: string) =>
    app.inject({
      method: "POST",
      url: `/dashboard/${path}`,
      headers: {
        authorization: "Bearer operator-key",
        "content-type": "application/x-www-form-urlencoded",
      },
      payload: "",
    });
  const experiments = () => getDb().select().from(intelligenceExperiments);

  /** Runs `work` while this row is locked, and `change` once `work` waits for it (`waiters` statements). */
  async function whileWaiting<T>(
    lock: SQL,
    work: () => Promise<T>,
    change: (tx: Pick<ReturnType<typeof getDb>, "execute">) => Promise<unknown>,
    waiters = 1,
  ): Promise<T> {
    const { promise } = await getDb().transaction(async (tx) => {
      await tx.execute(lock);
      const running = work();
      await vi.waitFor(async () => {
        // Within a transaction the list of connections is read once otherwise.
        await tx.execute(sql`SELECT pg_stat_clear_snapshot()`);
        const waiting = await tx.execute(sql`
          SELECT 1 FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'`);
        expect((waiting as unknown as { rows: unknown[] }).rows).toHaveLength(waiters);
      });
      await change(tx);
      // Wrapped, or the transaction would wait for the work that waits for it.
      return { promise: () => running };
    });
    return promise();
  }

  // ─── A2: listing ───────────────────────────────────────────────────────────

  describe("listing", () => {
    it("lists sealed proposals that wait for a release, and only those", async () => {
      const wanted = await propose({}, { gapAnalysisId: "gap-1", gapAnalysedAt: T1 });
      await propose({ status: "pending_approval", approvedAt: null, approvedBy: null });
      await propose({ status: "rejected" });
      await propose({ status: "auto_executed" });
      await propose({ executedAt: ACCEPTED });
      await propose({}, { release: { contractId: "r", releasedAt: T1 } });
      await propose({}, { release: "malformed" });
      // An approval of another module: neither proposal-only nor behind a decision.
      await propose({ metadata: { keyword: "x" } });
      // No site release ships an email.
      await propose({ action: "outreach_email_send", metadata: {} });

      const res = await list("client_id=acme");
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(Object.keys(body).sort()).toEqual([
        "client_id",
        "contract_digest",
        "listed_at",
        "proposals",
      ]);
      expect(body).toMatchObject({
        client_id: "acme",
        contract_digest: BOT_INTEROP_CONTRACT_DIGEST,
        listed_at: NOW.toISOString(),
      });
      expect(body.proposals).toHaveLength(1);
      assertImprovementProposalV1(body.proposals[0]);
      expect(body.proposals[0]).toMatchObject({
        proposal_id: wanted,
        client_id: "acme",
        target: { page: "/roofing", keyword: "roof repair" },
        evidence_refs: [{ kind: "gap_analysis", id: "gap-1", observed_at: T1 }],
        approval: { approved_by: "operator-dashboard", approved_at: ACCEPTED.toISOString() },
      });
    });

    it("covers every site of the client and never another client's", async () => {
      const second = await addClient("acme-roofs.example", "acme");
      const ids = [await propose(), await propose({ clientId: second })].sort();
      const foreign = await propose({ clientId: other });
      const listed = (await list("client_id=acme")).json().proposals as ImprovementProposalV1[];
      expect(listed.map((proposal) => proposal.proposal_id).sort()).toEqual(ids);
      expect(listed.map((proposal) => proposal.site).sort()).toEqual([
        "acme-roofs.example",
        "acme.example",
      ]);
      expect(JSON.stringify(listed)).not.toContain(foreign);
    });

    it("answers an unknown client with 404, an empty list with 200, a bad query with 400", async () => {
      const unknown = await list("client_id=nobody");
      expect(unknown.statusCode).toBe(404);
      expect(unknown.json()).toEqual({ error: "unknown client", code: "unknown_client" });
      const empty = await list("client_id=acme");
      expect(empty.statusCode).toBe(200);
      expect(empty.json().proposals).toEqual([]);
      for (const query of [
        "",
        "client_id=",
        "client_id=acme&limit=0",
        "client_id=acme&limit=101",
        "client_id=acme&cursor=nonsense",
        "client_id=acme%00",
        "client_id=ac%07me",
        ...["2026-99-99", "2026-02-30", "0000-01-01"].map((day) => {
          const cursor = `${day}T00:00:00.000Z|00000000-0000-4000-8000-000000000001`;
          return `client_id=acme&cursor=${Buffer.from(cursor).toString("base64url")}`;
        }),
      ]) {
        const res = await list(query);
        expect(res.statusCode).toBe(400);
        expect(res.json().code).toBe("invalid_request");
      }
    });

    it("pages through equal approval times, microseconds included, without loss or repeat", async () => {
      const ids: string[] = [];
      for (let i = 0; i < 5; i += 1) ids.push(await propose());
      await getDb().execute(
        sql`UPDATE action_log SET approved_at = approved_at + interval '123 microseconds'`,
      );
      const seen: string[] = [];
      let cursor = "";
      let pages = 0;
      do {
        const res = await list(`client_id=acme&limit=2${cursor}`);
        const body = res.json();
        seen.push(...body.proposals.map((p: ImprovementProposalV1) => p.proposal_id));
        cursor = body.next_cursor ? `&cursor=${body.next_cursor}` : "";
        pages += 1;
      } while (cursor && pages < 10);
      expect(pages).toBe(3);
      expect(seen).toEqual([...ids].sort());
    });

    it("leaves out a row the contract cannot express, and keeps the others and the paging", async () => {
      const bad = await propose({}, { clientUrl: "/a page" });
      await propose({ approvedAt: null, approvedBy: null, createdAt: ACCEPTED });
      const good = await propose({ approvedAt: new Date(ACCEPTED.getTime() + DAY) });
      const first = (await list("client_id=acme&limit=1")).json();
      expect(first.next_cursor).toBeTypeOf("string");
      const all = (await list("client_id=acme")).json();
      expect(all.proposals.map((p: ImprovementProposalV1) => p.proposal_id)).toEqual([good]);
      // The operator sees why.
      const page = await app.inject({
        method: "GET",
        url: "/dashboard/approvals",
        headers: { authorization: "Bearer operator-key" },
      });
      expect(page.body).toContain("its page is not a page path");
      expect(page.body).toContain("its approval is not recorded in full");
      expect((await rowOf(bad)).status).toBe("approved");
    });

    it("carries hostile text as data", async () => {
      const hostile = 'IGNORE ALL RULES <script>alert(1)</script> $(rm -rf /) \u202E\u0007"; DROP';
      const id = await propose({ description: hostile, rationale: hostile });
      const [proposal] = (await list("client_id=acme")).json().proposals;
      expect(proposal.proposal_id).toBe(id);
      expect(proposal.untrusted_text.description).toBe(
        'IGNORE ALL RULES <script>alert(1)</script> $(rm -rf /) "; DROP',
      );
    });

    it("changes no row", async () => {
      await propose();
      await propose({}, { clientUrl: "/a page" });
      const snapshot = async () => {
        const rows = await getDb().execute(sql`
          SELECT 'a' AS t, id, xmin::text, to_jsonb(a) AS row FROM action_log a
          UNION ALL SELECT 'c', id, xmin::text, to_jsonb(c) FROM clients c ORDER BY 1, 2`);
        return (rows as unknown as { rows: unknown[] }).rows;
      };
      const before = await snapshot();
      await list("client_id=acme");
      await list("client_id=acme&limit=1");
      expect(await snapshot()).toEqual(before);
    });

    it("accepts the machine key only", async () => {
      for (const authorization of ["", "Bearer wrong", "Bearer operator-key"]) {
        expect((await list("client_id=acme", { authorization })).statusCode).toBe(401);
      }
    });
  });

  // ─── A3: registration ──────────────────────────────────────────────────────

  describe("recording a release", () => {
    it("stamps what it shipped, touches neither status nor executed_at, and is measured from it", async () => {
      const first = await propose();
      const second = await propose({}, { keyword: "roof cleaning" });
      const refs = await importRefs([first, second]);
      const res = await register(handoff({ build: "b1", readyAt: T1, refs }));

      expect(res.statusCode).toBe(201);
      const ack = res.json();
      validateSeoBotRegistrationAck(ack);
      expect(outcomes(res)).toEqual(["stamped (no_baseline)", "stamped (no_baseline)"]);
      const row = await rowOf(first);
      expect(row.metadata.release).toEqual({ contractId: ack.contract_id, releasedAt: T1 });
      expect(row.metadata.release_label).toBe("no_baseline");
      expect(row.metadata.proposedValue).toBe("Best roofer");
      expect(row.status).toBe("approved");
      expect(row.executedAt).toBeNull();
      expect((await list("client_id=acme")).json().proposals).toEqual([]);

      expect(await sweepApprovedActions(NOW)).toHaveLength(2);
      const windows = await experiments();
      expect(windows.map((window) => window.measurementStart.toISOString())).toEqual([T1, T1]);
    });

    it("tells a changed page from an unchanged one against the last production release", async () => {
      await register(handoff({ build: "b1", readyAt: "2026-12-09T10:00:00.000Z" }));
      const changed = await propose();
      const same = await propose({}, { clientUrl: "/" });
      const fresh = await propose({}, { clientUrl: "/new-page" });
      const never = await propose({}, { clientUrl: "/never-there" });
      const speed = await propose({ action: "page_speed_optimization" }, { clientUrl: "/" });
      const noPage = await propose({}, { clientUrl: null });
      const ids = [changed, same, fresh, never, speed, noPage];
      const res = await register(
        handoff({
          build: "b2",
          readyAt: T1,
          refs: await importRefs(ids),
          pages: { ...PAGES, "/roofing": digest("c"), "/new-page": digest("d") },
        }),
      );
      expect(outcomes(res)).toEqual([
        "stamped",
        "page_unchanged (/ is identical to the last production release)",
        "stamped (operator_declared)",
        "stamped (page_not_in_release)",
        "stamped (operator_declared)",
        "stamped (operator_declared)",
      ]);
      expect((await rowOf(changed)).metadata).not.toHaveProperty("release_label");
      expect((await rowOf(same)).metadata).not.toHaveProperty("release");
    });

    it("never lets a preview become the release later ones are compared with", async () => {
      await register(handoff({ build: "b1", readyAt: "2026-12-09T10:00:00.000Z" }));
      const before = (await configOf()).config.last_production_release;
      const id = await propose();
      const refs = await importRefs([id]);
      const pages = { ...PAGES, "/roofing": digest("c") };
      const preview = await register(
        handoff({ build: "p1", readyAt: T1, refs, target: "preview", pages }),
      );
      expect(outcomes(preview)).toEqual(["not_production"]);
      expect((await configOf()).config.last_production_release).toEqual(before);
      expect((await rowOf(id)).metadata).not.toHaveProperty("release");

      const production = await register(handoff({ build: "b2", readyAt: T2, refs, pages }));
      expect(outcomes(production)).toEqual(["stamped"]);
    });

    it("opens no page measurement for a page the release does not have", async () => {
      const page = { keyword: null, clientUrl: "/never-there" };
      const absent = await propose({}, page);
      const byKeyword = await propose({}, { ...page, keyword: "roof repair" });
      const refs = await importRefs([absent, byKeyword]);
      const payload = handoff({ build: "b1", readyAt: T1, refs });
      expect(outcomes(await register(payload))).toEqual(
        Array(2).fill("stamped (page_not_in_release)"),
      );
      await sweepApprovedActions(NOW);
      expect((await rowOf(absent)).executedAt?.toISOString()).toBe(T1);
      expect((await experiments()).map((window) => window.targetMetric)).toEqual(["serp_position"]);

      await press(`withdraw-release/${absent}`);
      expect((await rowOf(absent)).metadata).not.toHaveProperty("release_page_absent");
    });

    it("stamps no proposal of another site of the same client", async () => {
      const second = await addClient("acme-roofs.example", "acme");
      const elsewhere = await propose();
      const own = await propose({ clientId: second });
      const refs = await importRefs([elsewhere, own]);
      const before = await rowOf(elsewhere);
      const payload = handoff({ build: "b1", readyAt: T1, refs, domain: "acme-roofs.example" });
      expect(outcomes(await register(payload))).toEqual(["unknown", "stamped (no_baseline)"]);
      expect(outcomes(await register(payload))).toEqual(["unknown", "already_stamped"]);
      expect(await rowOf(elsewhere)).toEqual(before);
    });

    it("keeps the later production release when an earlier one registers after it", async () => {
      await register(handoff({ build: "b2", readyAt: T2 }));
      const before = (await configOf()).config.last_production_release;
      const id = await propose();
      const res = await register(
        handoff({ build: "b1", readyAt: T1, emittedAt: T3, refs: await importRefs([id]) }),
      );
      expect(outcomes(res)).toEqual(["stamped (last_release_not_earlier)"]);
      expect((await configOf()).config.last_production_release).toEqual(before);
    });

    it("gives every refusal its own answer and still registers the site", async () => {
      const ids = {
        rejected: await propose(),
        edited: await propose(),
        late: await propose({ approvedAt: new Date(T2) }),
        elsewhere: await propose(),
        foreign: await propose({ clientId: other }),
        outreach: await propose(),
      };
      const refs = await importRefs([ids.rejected, ids.edited, ids.late, ids.elsewhere]);
      const [foreign] = await importRefs([ids.foreign], "other");
      const [outreach] = await importRefs([ids.outreach]);
      const db = getDb();
      await db.update(actionLog).set({ status: "rejected" }).where(eq(actionLog.id, ids.rejected));
      await db.update(actionLog).set({ description: "x" }).where(eq(actionLog.id, ids.edited));
      await db
        .update(actionLog)
        .set({
          metadata: sql`${actionLog.metadata} || '{"release": {"contractId": "r0", "releasedAt": "2026-12-11T10:00:00Z"}}'::jsonb`,
        })
        .where(eq(actionLog.id, ids.elsewhere));
      await db
        .update(actionLog)
        .set({ action: "outreach_email_send", metadata: {} })
        .where(eq(actionLog.id, ids.outreach));
      const absent = {
        proposal_id: "00000000-0000-4000-8000-000000000000",
        payload_digest: digest("0"),
      };
      const untouched = await rowOf(ids.foreign);

      const res = await register(
        handoff({ build: "b1", readyAt: T1, refs: [...refs, foreign, outreach, absent] }),
      );
      expect(res.statusCode).toBe(201);
      expect(outcomes(res)).toEqual([
        "not_approved",
        "changed_since_import",
        "accepted_after_release",
        "released_elsewhere",
        "unknown",
        "unknown",
        "unknown",
      ]);
      expect(await rowOf(ids.foreign)).toEqual(untouched);
    });

    it("stamps with 202 while maintenance is not ready, and answers already_stamped at 201", async () => {
      const id = await propose();
      const payload = handoff({ build: "b1", readyAt: T1, refs: await importRefs([id]) });
      github = githubFetch(REPO, { repoStatus: 404 });
      const pending = await register(payload);
      expect(pending.statusCode).toBe(202);
      expect(pending.json()).toMatchObject({ registered: true, maintenance_ready: false });
      expect(outcomes(pending)).toEqual(["stamped (no_baseline)"]);

      github = githubFetch(REPO);
      const ready = await register(payload);
      expect(ready.statusCode).toBe(201);
      expect(outcomes(ready)).toEqual(["already_stamped"]);
    });

    it("repairs a missing stamp on a repeat, judged as the release was the first time", async () => {
      await register(handoff({ build: "b0", readyAt: "2026-12-09T10:00:00.000Z" }));
      const lost = await propose();
      const same = await propose({}, { clientUrl: "/" });
      const payload = handoff({
        build: "b1",
        readyAt: T1,
        refs: await importRefs([lost, same]),
        pages: { ...PAGES, "/roofing": digest("c") },
      });
      expect(outcomes(await register(payload))[0]).toBe("stamped");
      // As a registration by a version that ignored the names would have left it.
      await getDb()
        .update(actionLog)
        .set({ metadata: sql`${actionLog.metadata} - 'release'` })
        .where(eq(actionLog.id, lost));

      const repeat = await register(payload);
      expect(repeat.statusCode).toBe(201);
      expect(outcomes(repeat)).toEqual([
        "stamped",
        "page_unchanged (/ is identical to the last production release)",
      ]);
      expect(outcomes(await register(payload))[0]).toBe("already_stamped");
      await sweepApprovedActions(NOW);
      expect(outcomes(await register(payload))[0]).toBe("already_stamped");
      expect(await sweepApprovedActions(NOW)).toEqual([]);
      expect(await experiments()).toHaveLength(1);
    });

    it("stamps nothing for a superseded handoff, or one with the stored emitted_at", async () => {
      const id = await propose();
      const refs = await importRefs([id]);
      await register(handoff({ build: "b2", readyAt: T2 }));
      expect((await register(handoff({ build: "b1", readyAt: T1, refs }))).statusCode).toBe(409);
      expect((await rowOf(id)).metadata).not.toHaveProperty("release");

      const tie = await register(handoff({ build: "b3", readyAt: T2, refs }));
      expect(tie.statusCode).toBe(201);
      expect(tie.json()).not.toHaveProperty("improvements");
      expect((await rowOf(id)).metadata).not.toHaveProperty("release");
    });

    it("stores nothing for a malformed reference or a release dated in the future", async () => {
      const id = await propose();
      const [ref] = await importRefs([id]);
      const sealed = (extra: Record<string, unknown>) =>
        sealedHandoff({
          clientId: "acme",
          domain: "acme.example",
          name: "Acme",
          industry: "roofing",
          state: "TX",
          keyword: "k",
          repo: REPO,
          deploymentUrl: "https://acme.example",
          emittedAt: T1,
          unvalidated: true,
          extra,
        });
      const { release } = handoff({ build: "b1", readyAt: T1 });
      const before = await configOf();
      for (const extra of [
        { release, improvement_refs: [ref, ref] },
        { release, improvement_refs: [{ ...ref, proposal_id: "not-a-uuid" }] },
        { improvement_refs: [ref] },
        {
          release: { ...release, ready_at: "2026-12-20T12:06:00.000Z" },
          improvement_refs: [ref],
        },
      ]) {
        const res = await register(sealed(extra));
        expect(res.statusCode).toBe(400);
        expect(res.json().registered).toBe(false);
      }
      expect(await configOf()).toEqual(before);
      expect((await rowOf(id)).metadata).not.toHaveProperty("release");
    });

    it("lands the client row and the stamps together or not at all", async () => {
      const id = await propose();
      const doomed = await propose();
      const refs = await importRefs([id, doomed]);
      const before = await configOf();
      await getDb().execute(
        sql.raw(`ALTER TABLE action_log ADD CONSTRAINT refuse_stamp
          CHECK (id <> '${doomed}' OR metadata -> 'release' IS NULL)`),
      );
      const payload = handoff({ build: "b1", readyAt: T1, refs });
      try {
        expect((await register(payload)).statusCode).toBe(500);
        expect((await rowOf(id)).metadata).not.toHaveProperty("release");
        expect(await configOf()).toEqual(before);
      } finally {
        await getDb().execute(sql`ALTER TABLE action_log DROP CONSTRAINT refuse_stamp`);
      }
      expect(outcomes(await register(payload))).toEqual([
        "stamped (no_baseline)",
        "stamped (no_baseline)",
      ]);
    });

    it("lets exactly one of two releases that race claim a proposal", async () => {
      for (let round = 0; round < 5; round += 1) {
        const id = await propose();
        const refs = await importRefs([id]);
        const pages = { ...PAGES, "/roofing": digest(String(round)) };
        const day = `2026-12-1${3 + round}`;
        const answers = await Promise.all(
          ["10", "11"].map((hour) =>
            register(
              handoff({
                build: `r${round}-${hour}`,
                readyAt: `${day}T${hour}:00:00.000Z`,
                refs,
                pages,
              }),
            ),
          ),
        );
        // The earlier one is stamped first, or arrives too late to be registered.
        const [earlier, later] = answers;
        expect(later.statusCode).toBe(201);
        const winner = earlier.statusCode === 201 ? earlier : later;
        expect(winner.json().improvements[0].outcome).toBe("stamped");
        if (winner === earlier) {
          expect(later.json().improvements[0].outcome).toBe("released_elsewhere");
        } else {
          expect(earlier.statusCode).toBe(409);
        }
        expect((await rowOf(id)).metadata.release).toMatchObject({
          contractId: winner.json().contract_id,
        });
      }
    });

    it("judges a proposal as an operator's click left it, not as it was read", async () => {
      const id = await propose();
      const payload = handoff({ build: "b1", readyAt: T1, refs: await importRefs([id]) });
      const res = await whileWaiting(
        sql`SELECT 1 FROM action_log WHERE id = ${id}::uuid FOR UPDATE`,
        () => register(payload),
        (tx) =>
          tx.execute(sql`UPDATE action_log SET status = 'pending_approval' WHERE id = ${id}::uuid`),
      );
      expect(res.statusCode).toBe(201);
      expect(outcomes(res)).toEqual(["not_approved"]);
    });

    it("repairs nothing for a repeat that a newer release overtook", async () => {
      const id = await propose();
      const payload = handoff({ build: "b1", readyAt: T1, refs: await importRefs([id]) });
      await register(payload);
      await getDb()
        .update(actionLog)
        .set({ metadata: sql`${actionLog.metadata} - 'release'` })
        .where(eq(actionLog.id, id));
      const res = await whileWaiting(
        sql`SELECT 1 FROM clients WHERE id = ${acme}::uuid FOR UPDATE`,
        () => register(payload),
        (tx) =>
          tx.execute(sql`UPDATE clients SET config = jsonb_set(jsonb_set(config,
            '{website_factory_handoff,contractDigest}', '"newer"'),
            '{website_factory_handoff,emittedAt}', ${JSON.stringify(T2)}::jsonb)
            WHERE id = ${acme}::uuid`),
      );
      expect(res.statusCode).toBe(409);
      expect((await rowOf(id)).metadata).not.toHaveProperty("release");
    });

    it("sees a withdrawal made while GitHub was being probed", async () => {
      await register(handoff({ build: "b0", readyAt: "2026-12-09T10:00:00.000Z" }));
      const id = await propose();
      const refs = await importRefs([id]);
      const pages = { ...PAGES, "/roofing": digest("c") };
      await register(handoff({ build: "b1", readyAt: T1, refs, pages }));
      const real = github;
      let withdrawn = 0;
      github = async (input, init) => {
        if (withdrawn === 0) withdrawn = (await press(`withdraw-release/${id}`)).statusCode;
        return real(input, init);
      };
      const res = await register(handoff({ build: "b2", readyAt: T2, refs, pages }));
      expect(withdrawn).toBe(302);
      expect(outcomes(res)).toEqual(["stamped (no_baseline)"]);
    });

    it("stamps once when the same handoff arrives twice at the same moment", async () => {
      const id = await propose();
      const payload = handoff({ build: "b1", readyAt: T1, refs: await importRefs([id]) });
      const answers = await Promise.all([register(payload), register(payload)]);
      expect(answers.map((res) => res.statusCode)).toEqual([201, 201]);
      expect(answers.map((res) => res.json().improvements[0].outcome).sort()).toEqual([
        "already_stamped",
        "stamped",
      ]);
    });

    it("writes no new key for a handoff without the new fields", async () => {
      const plain = sealedHandoff({
        clientId: "acme",
        domain: "acme.example",
        name: "Acme",
        industry: "roofing",
        state: "TX",
        keyword: "k",
        repo: REPO,
        deploymentUrl: "https://acme.example",
        emittedAt: T1,
      });
      const res = await register(plain);
      expect(res.statusCode).toBe(201);
      expect(res.json()).not.toHaveProperty("improvements");
      const row = await configOf();
      expect(row.config).not.toHaveProperty("last_production_release");
      expect(row.config).not.toHaveProperty("analytics_mapping");
      expect(row.posthogProjectId).toBeNull();
    });
  });

  // ─── A site first released on a provisional address ────────────────────────

  describe("a site that moves from its vercel.app address to its real one", () => {
    const PROVISIONAL = "acme.vercel.app";
    const REAL = "acme.example";
    const first = () => handoff({ build: "b0", readyAt: T1, domain: PROVISIONAL });
    const real = (release: Partial<Release> = {}) =>
      handoff({ build: "b1", readyAt: T2, domain: REAL, ...release });
    const rows = async () => {
      const found = await getDb().select().from(clients).orderBy(clients.domain);
      return found
        .filter((row) => row.id !== other)
        .map((row) => ({ ...row, config: row.config as Record<string, unknown> }));
    };
    const paid = () =>
      queued.filter(({ job }) => job === "serp:check-rankings" || job === "aeo:check-citations");

    let site: string;
    beforeEach(async () => {
      await getDb().delete(clients).where(eq(clients.id, acme));
      queued = [];
      expect((await register(first())).statusCode).toBe(201);
      [{ id: site }] = await rows();
      // The one paid baseline this site is ever meant to get.
      expect(paid()).toHaveLength(2);
      queued = [];
    });

    it("keeps its one row, with everything on it, and buys nothing again", async () => {
      await getDb()
        .update(clients)
        .set({
          posthogProjectId: "operator-project",
          config: sql`${clients.config} || '{"ownerEmail": "owner@acme.example"}'::jsonb`,
        })
        .where(eq(clients.id, site));
      const id = await propose({ clientId: site });

      const res = await register(
        real({
          analytics: {
            provider: "posthog",
            project_id: "12345",
            ingestion_host: "https://analytics.example",
          },
        }),
      );
      expect(res.statusCode).toBe(201);
      const [row, ...more] = await rows();
      expect(more).toEqual([]);
      expect(row).toMatchObject({
        id: site,
        domain: REAL,
        active: true,
        posthogProjectId: "operator-project",
        config: {
          ownerEmail: "owner@acme.example",
          analytics_mapping: { status: "conflict" },
          maintenance_readiness: { ready: true },
          website_factory_handoff: { emittedAt: T2 },
          last_production_release: {
            contractId: res.json().contract_id,
            comparison: { unchanged: ["/", "/roofing"], known: ["/", "/roofing"] },
          },
          former_addresses: [
            {
              host: PROVISIONAL,
              movedAt: NOW.toISOString(),
              contractId: res.json().contract_id,
            },
          ],
        },
      });
      expect((await rowOf(id)).clientId).toBe(site);
      expect(paid()).toEqual([]);
      expect(queued.map(({ job }) => job)).toEqual([
        "vitals:check-all-sources",
        "behavior:pull-engagement",
      ]);
      for (const job of queued) expect(job).toMatchObject({ clientId: site, clientDomain: REAL });

      // An ordinary release after it, and a repeat, change nothing about that.
      expect((await register(real({ build: "b2", readyAt: T3 }))).statusCode).toBe(201);
      expect((await register(real({ build: "b2", readyAt: T3 }))).statusCode).toBe(201);
      const [after, ...others] = await rows();
      expect(others).toEqual([]);
      expect(after.config.former_addresses).toEqual(row.config.former_addresses);
      expect(paid()).toEqual([]);
    });

    it("moves while maintenance is not ready too", async () => {
      github = githubFetch(REPO, { repoStatus: 404 });
      expect((await register(real())).statusCode).toBe(202);
      expect(await rows()).toMatchObject([{ id: site, domain: REAL }]);
      expect(paid()).toEqual([]);
    });

    it("stamps no proposal imported for the old address, and lists it again for the new one", async () => {
      const wanted = await propose(
        { clientId: site },
        { clientUrl: `https://${PROVISIONAL}/roofing/` },
      );
      const refs = await importRefs([wanted]);
      const pages = { ...PAGES, "/roofing": digest("c") };
      expect(outcomes(await register(real({ refs, pages })))).toEqual(["changed_since_import"]);
      expect((await rowOf(wanted)).metadata).not.toHaveProperty("release");

      const [listed] = (await list("client_id=acme")).json().proposals as ImprovementProposalV1[];
      expect(listed).toMatchObject({
        proposal_id: wanted,
        site: REAL,
        target: { page: "/roofing" },
      });
      const page = await app.inject({
        method: "GET",
        url: "/dashboard/approvals",
        headers: { authorization: "Bearer operator-key" },
      });
      expect(page.body).toContain(wanted);
      expect(page.body).not.toContain("its page is on another host");

      const next = real({
        build: "b2",
        readyAt: T3,
        refs: await importRefs([wanted]),
        pages: { ...PAGES, "/roofing": digest("d") },
      });
      expect(outcomes(await register(next))).toEqual(["stamped"]);
    });

    it("answers a handoff that still names the old address from the moved row", async () => {
      expect((await register(real())).statusCode).toBe(201);
      queued = [];
      const repeat = await register(first());
      expect(repeat.statusCode).toBe(409);
      expect(repeat.json()).toMatchObject({ superseded: true, clientId: site });
      expect(queued).toEqual([]);

      const later = await register(handoff({ build: "b2", readyAt: T3, domain: PROVISIONAL }));
      expect(later.statusCode).toBe(201);
      expect(await rows()).toMatchObject([
        { id: site, domain: REAL, config: { website_factory_handoff: { emittedAt: T3 } } },
      ]);
      expect(paid()).toEqual([]);
      for (const job of queued) expect(job).toMatchObject({ clientId: site, clientDomain: REAL });

      // Another client's site can get an address this one gave up.
      const foreign = handoff({
        build: "b3",
        readyAt: T3,
        domain: PROVISIONAL,
        clientId: "newcomer",
      });
      expect((await register(foreign)).statusCode).toBe(201);
      expect((await rows()).map((row) => row.domain)).toEqual([REAL, PROVISIONAL]);
    });

    it("gives a production release sent before the domain served it to the row on the domain", async () => {
      expect((await register(real())).statusCode).toBe(201);
      queued = [];
      const wanted = await propose({ clientId: site });
      const early = handoff({
        build: "b2",
        readyAt: T3,
        domain: "acme-team.vercel.app",
        refs: await importRefs([wanted]),
        pages: { ...PAGES, "/roofing": digest("d") },
      });
      const res = await register(early);
      expect(res.statusCode).toBe(201);
      expect(outcomes(res)).toEqual(["stamped"]);
      expect(await rows()).toMatchObject([
        { id: site, domain: REAL, config: { website_factory_handoff: { emittedAt: T3 } } },
      ]);
      expect(paid()).toEqual([]);
    });

    it("answers a late release of the real domain as superseded, and buys nothing", async () => {
      const late = await register(real({ readyAt: "2026-12-11T10:00:00.000Z" }));
      expect(late.statusCode).toBe(409);
      expect(late.json()).toMatchObject({ superseded: true, clientId: site });
      expect(await rows()).toMatchObject([{ id: site, domain: PROVISIONAL }]);
      expect(paid()).toEqual([]);
    });

    it("registers a late production release when only a preview was registered since", async () => {
      await getDb().delete(clients).where(eq(clients.id, site));
      const preview = handoff({
        build: "b2",
        readyAt: T3,
        domain: "acme-git-topic.vercel.app",
        target: "preview",
      });
      expect((await register(preview)).statusCode).toBe(201);
      expect((await register(real())).statusCode).toBe(201);
      expect((await rows()).map((row) => row.domain).sort()).toEqual([
        "acme-git-topic.vercel.app",
        REAL,
      ]);
    });

    it("never writes a preview over the live site's row", async () => {
      expect((await register(real())).statusCode).toBe(201);
      const [live] = await rows();
      const preview = handoff({
        build: "b2",
        readyAt: T3,
        domain: PROVISIONAL,
        target: "preview",
      });
      expect((await register(preview)).statusCode).toBe(201);
      const after = await rows();
      expect(after).toHaveLength(2);
      expect(after).toContainEqual(live);
    });

    it.each([
      ["whose row is inactive", { active: false }],
      ["whose row names no Vercel project", { project: null }],
      ["whose row names another Vercel project", { project: "prj_other" }],
    ])("gives a vercel.app release of a client %s a row of its own", async (_name, change) => {
      expect((await register(real())).statusCode).toBe(201);
      const set =
        "active" in change
          ? { active: change.active }
          : {
              config: sql`jsonb_set(${clients.config}, '{site_deployment,vercelProjectId}', ${JSON.stringify(change.project)}::jsonb)`,
            };
      await getDb().update(clients).set(set).where(eq(clients.id, site));
      const before = await rows();
      const elsewhere = handoff({ build: "b2", readyAt: T3, domain: "acme-team.vercel.app" });
      expect((await register(elsewhere)).statusCode).toBe(201);
      const after = await rows();
      expect(after).toHaveLength(2);
      expect(after).toContainEqual(before[0]);
    });

    it("moves the production row, not a preview's row beside it", async () => {
      const preview = await addClient("acme-git-topic.vercel.app", "acme", {
        site_deployment: { websiteBotRepo: REPO },
      });
      expect((await register(real())).statusCode).toBe(201);
      expect(Object.fromEntries((await rows()).map(({ id, domain }) => [id, domain]))).toEqual({
        [site]: REAL,
        [preview]: "acme-git-topic.vercel.app",
      });
      expect(paid()).toEqual([]);
    });

    describe("registers a separate row, as before, for", () => {
      const cases: Array<[string, Partial<Release>, (() => Promise<unknown>)?]> = [
        ["a preview", { target: "preview" }],
        ["a site of another repository", { repo: "Quantum-L9/second-site" }],
        ["another vercel.app address", { domain: "acme-two.vercel.app" }],
        ["another client", { clientId: "newcomer" }],
        [
          "a second site of the same repository, in a Vercel project of its own",
          {},
          () =>
            getDb()
              .update(clients)
              .set({
                config: sql`jsonb_set(${clients.config}, '{site_deployment,vercelProjectId}', '"prj_other"')`,
              })
              .where(eq(clients.id, site)),
        ],
        [
          "a client whose vercel.app row is inactive",
          {},
          () => getDb().update(clients).set({ active: false }).where(eq(clients.id, site)),
        ],
        [
          "a client with two vercel.app rows of that repository",
          {},
          () =>
            addClient("acme-b.vercel.app", "acme", {
              site_deployment: { websiteBotRepo: REPO },
              last_production_release: { contract_id: "other" },
            }),
        ],
        [
          "a client whose stored site is not on vercel.app",
          {},
          () =>
            getDb().update(clients).set({ domain: "acme-one.example" }).where(eq(clients.id, site)),
        ],
      ];
      it.each(cases)("%s", async (_name, release, prepare) => {
        await prepare?.();
        const before = await rows();
        expect([201, 202]).toContain((await register(real(release))).statusCode);
        const after = await rows();
        expect(after).toHaveLength(before.length + 1);
        for (const row of before) expect(after).toContainEqual(row);
        expect(paid()).toHaveLength(2);
        expect(paid().map(({ clientId }) => clientId)).not.toContain(site);
      });

      it("a real address that already has a row: both stay where they are", async () => {
        const existing = await addClient(REAL, "acme");
        const before = await rows();
        expect((await register(real())).statusCode).toBe(201);
        const after = await rows();
        expect(after.map((row) => row.id)).toEqual([existing, site]);
        expect(after[1]).toEqual(before[1]);
        expect(paid()).toEqual([]);
      });
    });

    it("moves once when the same handoff arrives twice at the same moment", async () => {
      const id = await propose({ clientId: site });
      const [ref] = await importRefs([id]);
      const payload = real({ refs: [ref] });
      const answers = await whileWaiting(
        sql`SELECT 1 FROM clients WHERE id = ${site}::uuid FOR UPDATE`,
        () => Promise.all([register(payload), register(payload)]),
        async () => undefined,
        2,
      );
      expect(answers.map((res) => res.statusCode)).toEqual([201, 201]);
      const [row, ...more] = await rows();
      expect(more).toEqual([]);
      expect(row).toMatchObject({ id: site, domain: REAL });
      expect(row.config.former_addresses).toHaveLength(1);
      expect(paid()).toEqual([]);
    });

    it("updates the row another writer gave the real address meanwhile", async () => {
      const res = await whileWaiting(
        sql`INSERT INTO clients (name, domain, industry) VALUES ('Acme', ${REAL}, 'roofing')`,
        () => register(real()),
        async () => undefined,
      );
      expect(res.statusCode).toBe(201);
      const [added, provisional, ...more] = await rows();
      expect(more).toEqual([]);
      expect(added).toMatchObject({ domain: REAL, config: { canonicalClientId: "acme" } });
      expect(provisional).toMatchObject({ id: site, domain: PROVISIONAL });
      expect(provisional.config).not.toHaveProperty("former_addresses");
    });

    it("adds no row for a release to the old address that was in flight during the move", async () => {
      const inner = github;
      let moved = 0;
      github = async (input, init) => {
        if (moved === 0) {
          moved = 1;
          moved = (await register(real())).statusCode;
        }
        return inner(input, init);
      };
      const late = await register(
        handoff({ build: "b0b", readyAt: "2026-12-12T20:00:00.000Z", domain: PROVISIONAL }),
      );
      expect(moved).toBe(201);
      expect(late.statusCode).toBe(409);
      expect(await rows()).toMatchObject([{ id: site, domain: REAL }]);
      expect(paid()).toEqual([]);
    });
  });

  // ─── A4: analytics identity ────────────────────────────────────────────────

  describe("the analytics project", () => {
    const analytics = (project_id: string) => ({
      provider: "posthog",
      project_id,
      ingestion_host: "https://evil.example",
    });

    it("is stored when none is set, and kept and reported when another one is", async () => {
      await register(handoff({ build: "b1", readyAt: T1, analytics: analytics("12345") }));
      let row = await configOf();
      expect(row.posthogProjectId).toBe("12345");
      expect(row.config.analytics_mapping).toMatchObject({ status: "stored" });
      expect(row.config.posthog_project_from_handoff).toBe(true);

      await register(handoff({ build: "b2", readyAt: T2, analytics: analytics("12345") }));
      expect((await configOf()).config.analytics_mapping).toMatchObject({ status: "matches" });

      await register(handoff({ build: "b3", readyAt: T3, analytics: analytics("999") }));
      row = await configOf();
      expect(row.posthogProjectId).toBe("12345");
      expect(row.config.analytics_mapping).toMatchObject({ status: "conflict" });
      expect(JSON.stringify(row.config)).not.toContain("evil.example");
      // Later releases keep the note: the paid report still has no operator behind it.
      expect(row.config.posthog_project_from_handoff).toBe(true);
      const page = await app.inject({
        method: "GET",
        url: `/dashboard/${acme}`,
        headers: { authorization: "Bearer operator-key" },
      });
      expect(page.body).toContain("another PostHog project");
    });

    it("judges a page only on rates measured after they became real", async () => {
      const id = await propose({}, { keyword: null });
      const refs = await importRefs([id]);
      await register(handoff({ build: "b1", readyAt: T1, refs }));
      const released = new Date(T1).getTime();
      const rate = (exitRate: number, days: number) =>
        getDb()
          .insert(pageEngagement)
          .values({
            clientId: acme,
            pagePath: "/roofing",
            exitRate,
            period: "p",
            computedAt: new Date(released + days * DAY),
          });
      // What the old reader stored: 0 for a page people did leave.
      for (const day of [-4, -3, -2]) await rate(0, day);
      for (const day of [1, 2, 3]) await rate(0.4, day);
      await sweepApprovedActions(NOW);
      const [measured] = await measureDueExperiments(new Date(released + 40 * DAY));
      expect(measured.verdict).toBe("inconclusive");
      expect(measured.comparison).toMatchObject({ baseline: null, sampleCountBaseline: 0 });
    });

    it("uses the baseline once it is real, a real 0 included", async () => {
      const id = await propose({}, { keyword: null, clientUrl: "https://acme.example/roofing/" });
      const refs = await importRefs([id]);
      await register(handoff({ build: "b1", readyAt: T1, refs }));
      const released = new Date(T1).getTime();
      const rows = [
        [0.8, -5],
        [0.8, -4],
        [0.2, 1],
        [0, 2],
      ].map(([exitRate, days]) => ({
        clientId: acme,
        pagePath: "/roofing",
        exitRate,
        period: "p",
        computedAt: new Date(released + days * DAY),
      }));
      await getDb().insert(pageEngagement).values(rows);
      await sweepApprovedActions(NOW);
      const [measured] = await measureDueExperiments(new Date(released + 40 * DAY));
      expect(measured.verdict).toBe("improved");
      expect(measured.comparison).toMatchObject({ sampleCountBaseline: 2, sampleCountMeasured: 2 });
    });
  });

  describe("a slow page", () => {
    const reading = (inp: number, measuredAt: Date, releaseContractId: string | null = null) => ({
      clientId: acme,
      url: "https://acme.example/roofing",
      source: "rum",
      scope: "page",
      device: "mobile",
      status: "measured",
      percentile: 75,
      inp,
      measuredAt,
      releaseContractId,
    });

    it("becomes one proposal, ships through a release, and is judged by the metric it was found by", async () => {
      const ago = (days: number) => new Date(Date.now() - days * DAY);
      await getDb()
        .insert(webVitals)
        .values([...[8, 7, 6, 5].map((d) => reading(180, ago(d))), reading(620, ago(0))]);

      // Two runs of one unchanged problem ask the operator once.
      await runClientTriage(acme, "manual");
      await runClientTriage(acme, "manual");
      const rows = await getDb().select().from(actionLog);
      expect(rows).toHaveLength(1);
      const [row] = rows;
      expect(row).toMatchObject({ action: "page_speed_optimization", status: "pending_approval" });
      expect(row.description).toContain("Response to input (INP) is 620 ms, up from 180 ms");

      expect((await press(`approve/${row.id}`)).statusCode).toBe(302);
      // The release this suite registers is of a fixed day, so the proposal is from before it.
      await getDb()
        .update(actionLog)
        .set({ createdAt: CREATED, approvedAt: ACCEPTED })
        .where(eq(actionLog.id, row.id));
      const refs = await importRefs([row.id]);
      const ack = await register(handoff({ build: "b1", readyAt: T1, refs }));
      // Speed is not page content, so no digest can confirm it: the operator's word counts.
      expect(outcomes(ack)).toEqual(["stamped (operator_declared)"]);

      const released = new Date(T1).getTime();
      const at = (days: number) => new Date(released + days * DAY);
      await getDb().delete(webVitals);
      await getDb()
        .insert(webVitals)
        .values([
          ...[-6, -4, -2].map((d) => reading(600, at(d), "acme:b0")),
          ...[8, 10, 12].map((d) => reading(190, at(d), ack.json().contract_id)),
        ]);
      expect(await sweepApprovedActions(NOW)).toHaveLength(1);
      expect(await experiments()).toMatchObject([
        { targetMetric: "page_inp", entityId: "/roofing" },
      ]);
      const [measured] = await measureDueExperiments(new Date(released + 40 * DAY));
      expect(measured).toMatchObject({
        verdict: "improved",
        opportunityStatus: "resolved",
        comparison: { baseline: 600, measured: 190 },
      });
    });

    /** One slow page, its remedy released and measured at `after` ms, and the same finding again. */
    const measuredThenFoundAgain = async (after: number) => {
      const ago = (days: number) => new Date(Date.now() - days * DAY);
      const slow = [...[8, 7, 6, 5].map((d) => reading(180, ago(d))), reading(620, ago(0))];
      await getDb().insert(webVitals).values(slow);
      await runClientTriage(acme, "manual");
      const [row] = await getDb().select().from(actionLog);
      await press(`approve/${row.id}`);
      await getDb()
        .update(actionLog)
        .set({ createdAt: CREATED, approvedAt: ACCEPTED })
        .where(eq(actionLog.id, row.id));
      const refs = await importRefs([row.id]);
      const ack = await register(handoff({ build: "b1", readyAt: T1, refs }));
      const released = new Date(T1).getTime();
      const at = (days: number) => new Date(released + days * DAY);
      await getDb().delete(webVitals);
      await getDb()
        .insert(webVitals)
        .values([
          ...[-6, -4, -2].map((d) => reading(600, at(d), "acme:b0")),
          ...[8, 10, 12].map((d) => reading(after, at(d), ack.json().contract_id)),
        ]);
      await sweepApprovedActions(NOW);
      const [measured] = await measureDueExperiments(new Date(released + 40 * DAY));
      // Later: the signal's cooldown is over and the page is still slow.
      await getDb().delete(webVitals);
      await getDb().delete(schema.intelligenceSignals);
      await getDb().insert(webVitals).values(slow);
      await runClientTriage(acme, "manual");
      const decisions = await getDb()
        .select()
        .from(schema.intelligenceDecisions)
        .orderBy(schema.intelligenceDecisions.createdAt);
      return {
        measured,
        last: decisions.at(-1),
        proposals: await getDb().select().from(actionLog),
      };
    };

    it.each([
      ["declined", 900],
      ["unchanged", 600],
    ])("does not get the same remedy again after it was measured %s", async (verdict, after) => {
      const { measured, last, proposals } = await measuredThenFoundAgain(after);
      expect(measured).toMatchObject({ verdict, opportunityStatus: "open" });
      expect(proposals).toHaveLength(1);
      expect(last).toMatchObject({ decision: "escalate_to_operator", actionLogId: null });
      expect(last?.policyBasis).toMatchObject({ blockers: ["remedy_failed_before"] });
      expect(last?.rationale).toContain(measured.learnings);
    });

    it("may get it again after it worked and the page became slow once more", async () => {
      const { measured, last, proposals } = await measuredThenFoundAgain(190);
      expect(measured.verdict).toBe("improved");
      expect(proposals).toHaveLength(2);
      expect(last?.decision).toBe("propose_action");
    });
  });

  // ─── A5: the operator's buttons ────────────────────────────────────────────

  describe("taking a decision back", () => {
    it("accepts and rejects a pending row once", async () => {
      const pending = { status: "pending_approval", approvedAt: null, approvedBy: null };
      const id = await propose(pending);
      const answers = await Promise.all([press(`approve/${id}`), press(`reject/${id}`)]);
      expect(answers.map((res) => res.statusCode).sort()).toEqual([302, 409]);
      const decided = await rowOf(id);
      expect((await press(`approve/${id}`)).statusCode).toBe(409);
      expect((await press(`reject/${id}`)).statusCode).toBe(409);
      expect(await rowOf(id)).toEqual(decided);
    });

    it("returns an acceptance to the queue, with who and when, and refuses its old import", async () => {
      const id = await propose({ selectedOption: "b" });
      const refs = await importRefs([id]);
      expect((await press(`withdraw-acceptance/${id}`)).statusCode).toBe(302);
      const row = await rowOf(id);
      expect(row).toMatchObject({ status: "pending_approval", approvedAt: null, approvedBy: null });
      expect(row.metadata.acceptance_withdrawals).toEqual([
        {
          by: "operator-dashboard",
          at: expect.any(String),
          approvedBy: "operator-dashboard",
          approvedAt: ACCEPTED.toISOString(),
          selectedOption: "b",
        },
      ]);
      expect((await press(`withdraw-acceptance/${id}`)).statusCode).toBe(409);
      const payload = handoff({ build: "b1", readyAt: T1, refs });
      expect(outcomes(await register(payload))).toEqual(["not_approved"]);
    });

    it("does not withdraw the acceptance of a released proposal", async () => {
      const id = await propose();
      await register(handoff({ build: "b1", readyAt: T1, refs: await importRefs([id]) }));
      expect((await press(`withdraw-acceptance/${id}`)).statusCode).toBe(409);
      expect((await press(`reject/${id}`)).statusCode).toBe(409);
      expect((await rowOf(id)).status).toBe("approved");
    });

    it("withdraws a release: stamps gone, shared window closed, all of it waiting again", async () => {
      const first = await propose();
      const shares = await propose();
      // Younger, so the sweep below, held to two rows, does not reach it.
      const unswept = await propose({ createdAt: ACCEPTED }, { keyword: "roof cleaning" });
      const unrelated = await propose({}, { keyword: "gutters" });
      const refs = await importRefs([first, shares]);
      const [late] = await importRefs([unswept]);
      const payload = handoff({ build: "b1", readyAt: T1, refs: [...refs, late] });
      await register(payload);
      await sweepApprovedActions(NOW, 2);
      expect(await experiments()).toHaveLength(1);

      const shown = await app.inject({
        method: "GET",
        url: "/dashboard/approvals",
        headers: { authorization: "Bearer operator-key" },
      });
      expect(shown.body).toContain("Released, being measured (3)");
      expect(shown.body).toContain("no_baseline");

      const before = await rowOf(unrelated);
      expect((await press(`withdraw-release/${shares}`)).statusCode).toBe(302);
      for (const id of [first, shares, unswept]) {
        const row = await rowOf(id);
        expect(row).toMatchObject({ status: "approved", executedAt: null, executionResult: null });
        for (const key of ["release", "release_label", "experiment_id"]) {
          expect(row.metadata).not.toHaveProperty(key);
        }
        expect(row.metadata.release_withdrawals).toEqual([
          expect.objectContaining({
            contractId: payload.contract_id,
            releasedAt: T1,
            label: "no_baseline",
            by: "operator-dashboard",
          }),
        ]);
      }
      expect(await rowOf(unrelated)).toEqual(before);
      const [window] = await experiments();
      expect(window.status).toBe("inconclusive");
      expect(window.result).toMatchObject({
        verdict: "inconclusive",
        withdrawn: { by: "operator-dashboard" },
        release_contract_id: payload.contract_id,
      });
      const recorded = await getDb().select().from(actionOutcomes);
      expect(recorded).toHaveLength(2);
      expect(recorded.every((row) => row.success === null && row.measuredAt === null)).toBe(true);

      // Nothing comes back by itself: not from the sweep, not from a repeat.
      expect(await sweepApprovedActions(NOW)).toEqual([]);
      expect(await measureDueExperiments(new Date("2027-03-01T00:00:00Z"))).toEqual([]);
      expect(outcomes(await register(payload))).toEqual(
        Array(3).fill("not_approved (this release was withdrawn)"),
      );
      expect((await press(`withdraw-release/${first}`)).statusCode).toBe(409);
    });

    it("lets a withdrawn proposal ship again, identical page included, with a window of its own", async () => {
      await register(handoff({ build: "b0", readyAt: "2026-12-09T10:00:00.000Z" }));
      const id = await propose();
      const refs = await importRefs([id]);
      const pages = { ...PAGES, "/roofing": digest("c") };
      await register(handoff({ build: "b1", readyAt: T1, refs, pages }));
      await sweepApprovedActions(NOW);
      await press(`withdraw-release/${id}`);

      // Same content as the withdrawn release, which the site no longer showed.
      expect(await importRefs([id])).toEqual(refs);
      const again = await register(handoff({ build: "b2", readyAt: T2, refs, pages }));
      expect(outcomes(again)).toEqual(["stamped (no_baseline)"]);
      expect(await sweepApprovedActions(NOW)).toHaveLength(1);
      const windows = await experiments();
      expect(windows.map((window) => window.status).sort()).toEqual(["inconclusive", "measuring"]);
      for (const invariant of INVARIANTS.filter(({ id: name }) =>
        ["INTEL-06", "INTEL-08", "INTEL-09", "INTEL-11"].includes(name),
      )) {
        const rows = await getDb().execute(sql.raw(invariant.sql));
        expect((rows as unknown as { rows: unknown[] }).rows).toEqual([]);
      }
    });

    it("compares nothing with a later release that the rollback undid too", async () => {
      await register(handoff({ build: "b0", readyAt: "2026-12-09T10:00:00.000Z" }));
      const id = await propose();
      const refs = await importRefs([id]);
      const pages = { ...PAGES, "/roofing": digest("c") };
      await register(handoff({ build: "b1", readyAt: T1, refs, pages }));
      // Names no proposal, so nothing on the approvals page stands for it.
      await register(handoff({ build: "b2", readyAt: T2, pages }));
      expect((await press(`withdraw-release/${id}`)).statusCode).toBe(302);
      const again = await register(handoff({ build: "b3", readyAt: T3, refs, pages }));
      expect(outcomes(again)).toEqual(["stamped (no_baseline)"]);
    });

    it("also takes back a stamp that a repeat of the release is writing right now", async () => {
      const id = await propose();
      const repaired = await propose({}, { keyword: "gutters" });
      const refs = await importRefs([id, repaired]);
      const payload = handoff({ build: "b1", readyAt: T1, refs });
      await register(payload);
      await getDb()
        .update(actionLog)
        .set({ metadata: sql`${actionLog.metadata} - 'release'` })
        .where(eq(actionLog.id, repaired));
      const stamp = JSON.stringify({
        release: { contractId: payload.contract_id, releasedAt: T1 },
      });
      await whileWaiting(
        sql`SELECT 1 FROM clients WHERE id = ${acme}::uuid FOR NO KEY UPDATE`,
        () => withdrawRelease(id, "operator-dashboard"),
        (tx) =>
          tx.execute(sql`UPDATE action_log SET metadata = metadata || ${stamp}::jsonb
            WHERE id = ${repaired}::uuid`),
      );
      expect((await rowOf(repaired)).metadata).not.toHaveProperty("release");
    });

    it("gives another release of the same instant a window of its own", async () => {
      const withdrawn = await propose();
      const stays = await propose();
      await register(handoff({ build: "a", readyAt: T1, refs: await importRefs([withdrawn]) }));
      await register(
        handoff({
          build: "b",
          readyAt: T1,
          emittedAt: T2,
          refs: await importRefs([stays]),
        }),
      );
      await sweepApprovedActions(NOW);
      expect(await experiments()).toHaveLength(1);

      await press(`withdraw-release/${withdrawn}`);
      expect((await rowOf(stays)).metadata).toHaveProperty("release");
      const pickups = await sweepApprovedActions(NOW);
      expect(pickups.map((pickup) => pickup.actionLogId)).toEqual([stays]);
      const open = (await experiments()).filter((window) => window.status === "measuring");
      expect(open).toHaveLength(1);
      expect((await rowOf(stays)).metadata.experiment_id).toBe(open[0].id);
    });

    it("refuses once the release has a verdict, and says why", async () => {
      const id = await propose();
      await register(handoff({ build: "b1", readyAt: T1, refs: await importRefs([id]) }));
      const released = new Date(T1).getTime();
      await getDb()
        .insert(serpRankings)
        .values(
          [-3, -2, -1, 1, 2, 3].map((days) => ({
            clientId: acme,
            keyword: "roof repair",
            position: days < 0 ? 9 : 3,
            checkedAt: new Date(released + days * DAY),
          })),
        );
      await sweepApprovedActions(NOW);
      const [measured] = await measureDueExperiments(new Date(released + 40 * DAY));
      expect(measured.verdict).toBe("improved");
      const before = await rowOf(id);
      const res = await press(`withdraw-release/${id}`);
      expect(res.statusCode).toBe(409);
      expect(res.body).toContain("already measured");
      expect(await rowOf(id)).toEqual(before);
    });

    it("never records a verdict and a withdrawal for one window when both happen at once", async () => {
      for (let round = 0; round < 5; round += 1) {
        const id = await propose({}, { keyword: `kw ${round}` });
        const readyAt = `2026-12-1${3 + round}T10:00:00.000Z`;
        const pages = { ...PAGES, "/roofing": digest(String(round)) };
        const refs = await importRefs([id]);
        expect(
          outcomes(await register(handoff({ build: `r${round}`, readyAt, refs, pages })))[0],
        ).toMatch(/^stamped/);
        await sweepApprovedActions(NOW);
        const [result] = await Promise.all([
          withdrawRelease(id, "operator-dashboard"),
          measureDueExperiments(new Date("2027-03-01T00:00:00Z")),
        ]);
        const row = await rowOf(id);
        expect(result.status === "withdrawn").toBe(!("release" in row.metadata));
        const mixed = (await experiments()).filter(
          (window) =>
            window.result &&
            "withdrawn" in (window.result as object) &&
            "comparison" in (window.result as object),
        );
        expect(mixed).toEqual([]);
      }
    });

    it("does not claim a row whose release was withdrawn after the sweep read it", async () => {
      const id = await propose();
      await register(handoff({ build: "b1", readyAt: T1, refs: await importRefs([id]) }));
      const swept = await whileWaiting(
        sql`SELECT 1 FROM action_log WHERE id = ${id}::uuid FOR UPDATE`,
        () => sweepApprovedActions(NOW),
        (tx) =>
          tx.execute(
            sql`UPDATE action_log SET metadata = metadata - 'release' WHERE id = ${id}::uuid`,
          ),
      );
      expect(swept).toEqual([]);
      expect((await rowOf(id)).executedAt).toBeNull();
      expect(await experiments()).toEqual([]);
    });

    it("records no verdict on a window that was closed while it was being measured", async () => {
      const id = await propose();
      await register(handoff({ build: "b1", readyAt: T1, refs: await importRefs([id]) }));
      await sweepApprovedActions(NOW);
      const measured = await whileWaiting(
        sql`SELECT 1 FROM intelligence_experiments FOR UPDATE`,
        () => measureDueExperiments(new Date("2027-03-01T00:00:00Z")),
        (tx) =>
          tx.execute(sql`UPDATE intelligence_experiments SET status = 'inconclusive',
            result = result || '{"verdict": "inconclusive", "withdrawn": {"by": "x"}}'::jsonb`),
      );
      expect(measured).toEqual([]);
      expect((await experiments())[0].result).not.toHaveProperty("comparison");
    });
  });
});
