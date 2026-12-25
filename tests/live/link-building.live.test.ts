/* L9_META
 * layer: test
 * role: live_link_building
 * status: active
 */

/**
 * A prospect from discovery to a link that was there and is gone, on a real Postgres.
 * Providers, the model, name lookups and other sites' pages are fixtures. Every mail
 * transport and every request that is not a fixture fails the test.
 */

import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const world = vi.hoisted(() => ({
  backlinks: {} as Record<string, unknown[]>,
  /** Sites that already link to the client. */
  own: [] as string[],
  ownFails: false,
  score: 0.8 as unknown,
  hunter: {} as Record<string, unknown>,
  pages: new Map<string, string>(),
  asked: [] as string[],
  alerts: [] as Array<{ message: string }>,
  mails: 0,
  prompts: [] as string[],
  /** What the model throws. */
  modelFails: null as Error | null,
  ledger: "",
}));

vi.mock("nodemailer", () => ({
  default: { createTransport: () => ({ sendMail: async () => void world.mails++ }) },
}));
vi.mock("node:dns/promises", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:dns/promises")>()),
  lookup: async () => [{ address: "93.184.215.14", family: 4 }],
}));
vi.mock("axios", () => ({
  default: {
    isAxiosError: () => false,
    get: async (_url: string, { params }: { params: { domain: string } }) => {
      world.asked.push(`hunter:${params.domain}`);
      const answer = world.hunter[params.domain];
      if (answer instanceof Error) throw answer;
      return { data: { data: { emails: answer ? [answer] : [] } } };
    },
    post: async (
      url: string,
      [task]: [{ target: string; filters: [string, string, string[]] }],
    ) => {
      if (!url.endsWith("/backlinks/backlinks/live")) throw new Error(`unexpected ${url}`);
      const client = task.filters[0] === "domain_from";
      world.asked.push(`${client ? "own" : "rival"}:${task.target}`);
      if (client && world.ownFails) throw new Error("provider down");
      const items = client
        ? world.own
            .filter((d) => task.filters[2].includes(d))
            .map((d) => ({ domain_from: d, url_from: `https://${d}/our-friends` }))
        : (world.backlinks[task.target] ?? []);
      return {
        data: {
          status_code: 20000,
          cost: 0.0258,
          tasks: [{ status_code: 20000, result: [{ items }] }],
        },
      };
    },
  },
}));
vi.mock("../../src/build-intelligence/spend-ledger.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/build-intelligence/spend-ledger.js")>()),
  defaultSpendLedgerDir: () => world.ledger,
}));
vi.mock("../../src/llm/module-calls.js", () => ({
  extractJson: async (_profile: string, prompt: string) => {
    world.prompts.push(prompt);
    if (world.modelFails) throw world.modelFails;
    return world.score === undefined ? {} : { score: world.score };
  },
  generateText: async (_profile: string, _system: string, prompt: string) => {
    world.prompts.push(prompt);
    if (world.modelFails) throw world.modelFails;
    return "Dear editor";
  },
}));
vi.mock("../../src/services/notifications.js", () => ({
  getNotificationService: () => ({
    sendAlert: async (alert: { message: string }) => void world.alerts.push(alert),
  }),
}));

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeDb } from "../../src/core/database/index.js";
import { linkResourceExtractor } from "../../src/intelligence/link-signal.js";
import {
  measureDueExperiments,
  openExperiment,
} from "../../src/intelligence/outcome-attributor.js";
import { extractSignals, prospectReadyExtractor } from "../../src/intelligence/signal-extractor.js";
import { registerLinkHandlers } from "../../src/modules/link-building/index.js";
import { connect, dropClient, liveServicesUnavailable, seedClient } from "./services.js";

const skip = await liveServicesUnavailable();
const DAY = 86_400_000;
const handlers = new Map<string, (job: unknown) => Promise<void>>();
registerLinkHandlers({
  registerHandler: (name: string, handler: (job: unknown) => Promise<void>) =>
    handlers.set(name, handler),
} as never);

const link = (domain: string, over: Record<string, unknown> = {}) => ({
  domain_from: domain,
  url_from: `https://${domain}/resources/resin`,
  domain_from_rank: 50,
  page_from_title: "Resin identification codes explained",
  anchor: "resin codes",
  ...over,
});

describe.skipIf(skip)("a prospect, from discovery to a lost link", () => {
  let ctx: ReturnType<typeof connect>;
  let clientId: string;
  let otherId: string;
  let ledger: string;
  let config: Record<string, unknown>;
  const spec = (paths: string[]) => ({
    site_spec: {
      schema: "l9.discoverability-site-spec/v1",
      origin: "https://client.example",
      pages: paths.map((path) => ({ path, indexable: true })),
    },
  });
  const run = (name: string, id = clientId) =>
    handlers.get(name)?.({
      data: { clientId: id, clientDomain: "https://www.client.example", clientConfig: config },
    });
  const discover = (id?: string) => run("links:discover-prospects", id);
  const draft = () => run("links:process-outreach");
  const rows = async (query: ReturnType<typeof sql>) =>
    ((await ctx.db.execute(query)) as unknown as { rows: Record<string, unknown>[] }).rows;
  const stored = () =>
    rows(sql`
      SELECT referring_domain AS site, status, target_page AS page, contact_email AS email, tactic,
             link_state AS link, qualification ->> 'reason' AS reason
      FROM link_prospects WHERE client_id = ${clientId}::uuid AND referring_domain IS NOT NULL
      ORDER BY referring_domain
    `);
  const wipe = async () => {
    for (const table of [
      "link_prospects",
      "competitor_snapshots",
      "intelligence_experiments",
      "job_executions",
    ])
      await ctx.db.execute(sql`DELETE FROM ${sql.identifier(table)}`);
  };

  beforeAll(async () => {
    ctx = connect();
    clientId = await seedClient(ctx.db, `links-${Date.now()}`);
    otherId = await seedClient(ctx.db, `links-other-${Date.now()}`);
    ledger = mkdtempSync(join(tmpdir(), "links-ledger-"));
    world.ledger = ledger;
    process.env.HUNTER_API_KEY = "fixture";
    vi.stubGlobal("fetch", async (address: string) => {
      const url = new URL(address);
      world.asked.push(`page:${url.hostname}${url.pathname}`);
      const html = world.pages.get(`${url.hostname}${url.pathname}`);
      return html === undefined
        ? new Response("", { status: 404 })
        : new Response(html, { headers: { "content-type": "text/html" } });
    });
  });
  beforeEach(async () => {
    await wipe();
    world.backlinks = {};
    world.own = [];
    world.ownFails = false;
    world.score = 0.8;
    world.hunter = {};
    world.pages = new Map();
    world.asked = [];
    world.alerts = [];
    world.mails = 0;
    world.prompts = [];
    world.modelFails = null;
    config = { discoverability: spec(["/", "/resin-identification-codes"]) };
    for (const id of [clientId, otherId])
      for (const [rival, times] of [
        ["rival.example", 3],
        ["client.example", 9],
      ] as const)
        for (let n = 0; n < times; n++)
          await ctx.db.execute(sql`
            INSERT INTO competitor_snapshots (client_id, competitor_domain, keyword, position)
            VALUES (${id}::uuid, ${rival}, ${`k${n}`}, 1)
          `);
  });
  afterAll(async () => {
    vi.unstubAllGlobals();
    await wipe();
    await dropClient(ctx.db, clientId);
    await dropClient(ctx.db, otherId);
    await ctx.pool.end();
    await closeDb();
    rmSync(ledger, { recursive: true, force: true });
  });

  it("keeps new, relevant sites that fit a page, and says why it dropped the others", async () => {
    world.backlinks["rival.example"] = [
      link("good.example"),
      link("www.good.example", {
        url_from: "https://www.good.example/links/2",
        domain_from_rank: 40,
      }),
      link("friend.example"),
      link("spam.example", { backlink_spam_score: 90 }),
      link("weak.example", { domain_from_rank: 9 }),
      link("blog.client.example"),
      link("myclient.example", { page_from_title: "Cat pictures", anchor: "cats" }),
    ];
    world.own = ["www.friend.example"];
    world.hunter["good.example"] = { value: "Editor@good.example", first_name: "E" };
    await discover();
    expect(await stored()).toEqual([
      expect.objectContaining({ site: "friend.example", status: "existing_link", email: null }),
      expect.objectContaining({
        site: "good.example",
        status: "ready",
        page: "/resin-identification-codes",
        email: "Editor@good.example",
        tactic: "resource_page",
      }),
      expect.objectContaining({
        site: "myclient.example",
        status: "needs_resource",
        page: null,
        reason: "no_page_fits",
      }),
      expect.objectContaining({ site: "spam.example", status: "rejected", reason: "spam_score" }),
    ]);
    // Nobody is looked up who will not be written to, and the client is not its own rival.
    expect(world.asked.filter((ask) => /^(hunter|rival)/.test(ask))).toEqual([
      "rival:rival.example",
      "hunter:good.example",
    ]);

    // The next week: the same rows, no second model call, no second lookup.
    const calls = world.prompts.length;
    world.asked = [];
    await discover();
    expect(await stored()).toHaveLength(4);
    expect(world.prompts).toHaveLength(calls);
    expect(world.asked.filter((ask) => ask.startsWith("hunter"))).toEqual([]);
  });

  it("checks a site that links already on the page that does", async () => {
    world.backlinks["rival.example"] = [link("friend.example")];
    world.own = ["friend.example"];
    world.pages.set("friend.example/our-friends", '<a href="https://client.example/">x</a>');
    await discover();
    await discover();
    expect(await stored()).toEqual([
      expect.objectContaining({ status: "existing_link", link: "live" }),
    ]);
  });

  it("goes on when the model's answer cannot be read, and asks again next time", async () => {
    world.backlinks["rival.example"] = [link("a.example"), link("b.example")];
    world.modelFails = new Error("not JSON");
    await discover();
    expect((await stored()).map((row) => row.status)).toEqual(["needs_review", "needs_review"]);
    world.modelFails = null;
    await discover();
    expect((await stored()).map((row) => row.status)).toEqual(["needs_email", "needs_email"]);
  });

  it("stores a title that is cut in the middle of an emoji", async () => {
    const title = `resin codes ${"x".repeat(287)}😀`;
    world.backlinks["rival.example"] = [
      link("good.example", { page_from_title: title, anchor: "a\u0000b" }),
    ];
    await discover();
    expect(await stored()).toHaveLength(1);
  });

  it("stores nothing when it could not tell who links already", async () => {
    world.backlinks["rival.example"] = [link("good.example")];
    world.ownFails = true;
    await expect(discover()).rejects.toThrow();
    expect(await stored()).toEqual([]);
  });

  it("judges again a site the model gave no usable answer about, and never keeps it as fit", async () => {
    world.backlinks["rival.example"] = [link("good.example")];
    world.score = undefined;
    await discover();
    expect(await stored()).toEqual([
      expect.objectContaining({ status: "needs_review", tactic: "resource_page" }),
    ]);
    world.score = 0.1;
    await discover();
    expect(await stored()).toEqual([
      expect.objectContaining({ status: "rejected", reason: "not_relevant" }),
    ]);
  });

  it("looks a contact up again after a failure, and not after an answer", async () => {
    world.backlinks["rival.example"] = [link("a.example"), link("b.example")];
    world.hunter["a.example"] = new Error("timeout");
    await discover();
    expect((await stored()).map((row) => row.status)).toEqual(["needs_email", "needs_email"]);
    world.asked = [];
    world.hunter["a.example"] = { value: "a@a.example" };
    await discover();
    expect(world.asked.filter((ask) => ask.startsWith("hunter"))).toEqual(["hunter:a.example"]);
    expect((await stored()).map((row) => row.status)).toEqual(["ready", "needs_email"]);
  });

  it("proposes a page when several sites have nothing to link to, and matches them once it is there", async () => {
    config = { discoverability: spec(["/", "/about"]) };
    world.backlinks["rival.example"] = ["a", "b", "c"].map((name) => link(`${name}.example`));
    await discover();
    const { signals, failures } = await extractSignals(clientId, [linkResourceExtractor]);
    expect(failures).toEqual([]);
    expect(signals).toEqual([
      expect.objectContaining({ evidence: expect.objectContaining({ sites: 3 }) }),
    ]);
    config = { discoverability: spec(["/", "/resin-identification-codes"]) };
    await discover();
    expect((await stored()).map((row) => row.page)).toEqual(
      Array(3).fill("/resin-identification-codes"),
    );
    expect((await extractSignals(clientId, [linkResourceExtractor])).signals).toEqual([]);
  });

  it("drafts, sends nothing, writes to nobody twice and to nobody who said no", async () => {
    world.backlinks["rival.example"] = ["a", "b", "c", "d"].map((name) => link(`${name}.example`));
    world.hunter = {
      "a.example": { value: "one@group.example" },
      "b.example": { value: "ONE@group.example" },
      "c.example": { value: "c@c.example" },
      "d.example": { value: "d@d.example" },
    };
    await discover();
    // Said no after the prospect was found.
    config.outreach = { suppressed: ["c.example"] };
    await draft();
    await draft();
    const all = await stored();
    expect(all.filter((row) => row.status === "outreach_queued")).toHaveLength(2);
    expect(all.filter((row) => row.status === "suppressed")).toEqual([
      expect.objectContaining({ email: null }),
      expect.objectContaining({ email: null }),
    ]);
    const [{ sequence }] = await rows(sql`
      SELECT outreach_sequence AS sequence FROM link_prospects WHERE status = 'outreach_queued' LIMIT 1
    `);
    expect(sequence).toEqual([expect.objectContaining({ type: "initial", sent: false })]);
    expect(world.mails).toBe(0);
    expect(world.alerts.every(({ message }) => message.includes("Nothing was sent"))).toBe(true);
    expect(JSON.stringify(world.alerts)).not.toContain("@");
    // A draft is no link, and no rank.
    expect(all.map((row) => row.link)).toEqual([null, null, null, null]);
  });

  it("drafts once per prospect and keeps the cap when two runs meet", async () => {
    const names = Array.from({ length: 9 }, (_, n) => `s${n}.example`);
    world.backlinks["rival.example"] = names.map((name) => link(name));
    for (const name of names) world.hunter[name] = { value: `x@${name}` };
    await discover();
    world.prompts = [];
    await Promise.all([draft(), draft()]);
    expect(world.prompts).toHaveLength(5);
    expect(world.alerts).toHaveLength(5);
  });

  it("gives a prospect back when its draft failed, or its run stopped", async () => {
    world.backlinks["rival.example"] = [link("good.example")];
    world.hunter["good.example"] = { value: "e@good.example" };
    await discover();
    world.modelFails = new Error("timeout");
    await draft();
    expect((await stored())[0].status).toBe("ready");
    await ctx.db.execute(sql`
      UPDATE link_prospects SET status = 'outreach_queued', drafted_at = now() - interval '2 hours'
    `);
    world.modelFails = null;
    await draft();
    expect(world.alerts).toHaveLength(1);
  });

  it("does not draft for a site that already links to another page", async () => {
    world.backlinks["rival.example"] = [link("good.example")];
    world.hunter["good.example"] = { value: "e@good.example" };
    world.pages.set("good.example/resources/resin", '<a href="https://client.example/">x</a>');
    await discover();
    await discover();
    await draft();
    expect(await stored()).toEqual([
      expect.objectContaining({ status: "ready", link: "wrong_target" }),
    ]);
  });

  it("never drafts for a row from before sites were compared", async () => {
    await ctx.db.execute(sql`
      INSERT INTO link_prospects (client_id, target_url, contact_email, domain_rating, relevance_score, tactic, status)
      SELECT ${clientId}::uuid, 'https://old.example/' || n, n || '@old.example', 400, 0.9, 'guest_post', 'ready'
      FROM generate_series(1, 30) AS n
    `);
    await draft();
    expect(world.alerts).toEqual([]);
    expect((await extractSignals(clientId, [prospectReadyExtractor])).signals).toEqual([]);
  });

  it("holds one draft budget a week, whatever became of the prospects", async () => {
    world.backlinks["rival.example"] = Array.from({ length: 9 }, (_, n) => link(`s${n}.example`));
    world.hunter = Object.fromEntries(
      Array.from({ length: 9 }, (_, n) => [`s${n}.example`, { value: `x@s${n}.example` }]),
    );
    await discover();
    await draft();
    await ctx.db.execute(
      sql`UPDATE link_prospects SET status = 'rejected' WHERE status = 'outreach_queued'`,
    );
    await draft();
    expect(world.alerts).toHaveLength(5);
  });

  it("says a link is live only from the page, then lost, and keeps two clients apart", async () => {
    world.backlinks["rival.example"] = [link("good.example")];
    world.hunter["good.example"] = { value: "e@good.example" };
    await discover();
    await discover(otherId);
    await draft();
    const page = "good.example/resources/resin";
    const target =
      '<a rel="sponsored" href="https://client.example/resin-identification-codes">x</a>';
    const history: unknown[] = [];
    for (const html of [
      undefined,
      '<a href="https://client.example/">x</a>',
      target,
      "gone",
      "gone",
    ]) {
      if (html === undefined) world.pages.delete(page);
      else world.pages.set(page, html);
      await discover();
      history.push((await stored())[0].link);
    }
    expect(history).toEqual(["missing", "wrong_target", "live", "live", "lost"]);
    expect(await stored()).toEqual([expect.objectContaining({ status: "outreach_queued" })]);
    const [other] = await rows(
      sql`SELECT link_state FROM link_prospects WHERE client_id = ${otherId}::uuid`,
    );
    expect(other.link_state).toBeNull();
  });

  it("credits new links by when they were first seen, and leaves out the ones that were there", async () => {
    const released = new Date(Date.now() - 40 * DAY);
    await openExperiment({
      clientId,
      decisionId: null,
      actionOutcomeId: null,
      hypothesis: "h",
      targetMetric: "verified_backlinks",
      entityType: "client",
      entityId: "link_prospects",
      executedAt: released,
      releaseContractId: "r",
      baselineDays: 14,
      measurementDays: 28,
    });
    const seen = (site: string, status: string, ago: number) =>
      ctx.db.execute(sql`
        INSERT INTO link_prospects (client_id, target_url, referring_domain, tactic, status, link_state, link_first_seen)
        VALUES (${clientId}::uuid, 'https://x/', ${site}, 'unknown', ${status}, 'live', now() - ${ago} * interval '1 day')
      `);
    for (const n of [1, 2, 3]) await seen(`new${n}.example`, "outreach_queued", 20);
    for (const n of [1, 2, 3, 4]) await seen(`old${n}.example`, "existing_link", 45);
    for (const ago of [47, 33, 19])
      await ctx.db.execute(sql`
        INSERT INTO job_executions (job_name, client_id, status, started_at)
        VALUES ('links:discover-prospects', ${clientId}::uuid, 'completed', now() - ${ago} * interval '1 day')
      `);
    const [measured] = await measureDueExperiments();
    expect(measured).toMatchObject({
      verdict: "improved",
      comparison: { baseline: 0, sampleCountBaseline: 1 },
    });
  });
});
