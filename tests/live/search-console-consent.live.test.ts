/* L9_META
 * layer: test
 * role: live_integration_test
 * status: active
 */

/**
 * ADR-0030 on real Postgres: from the operator's link to stored rows, and that a consent for
 * one client never reads another's. The route, the security hook, the stores and the job are
 * the real ones; Google is a double.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { inArray, like } from "drizzle-orm";
import Fastify, { type FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const REDIRECT = "https://bot.example/google/search-console/consent";
const live = vi.hoisted(() => ({
  db: undefined as unknown,
  alerts: [] as Array<{ title: string; clientDomain?: string }>,
  logged: [] as unknown[],
  config: {
    NODE_ENV: "test",
    GOOGLE_OAUTH_CLIENT_ID: "fixture-client.apps.example",
    GOOGLE_OAUTH_CLIENT_SECRET: "fixture-oauth-client-secret",
    GOOGLE_OAUTH_REDIRECT_URL: "https://bot.example/google/search-console/consent",
  } as Record<string, string | undefined>,
}));
vi.mock("../../src/core/database/index.js", async () => {
  const [base, extensions] = await Promise.all([
    import("../../src/core/database/schema.js"),
    import("../../src/core/database/schema-extensions.js"),
  ]);
  return { schema: { ...base, ...extensions }, getDb: () => live.db, closeDb: async () => {} };
});
vi.mock("../../src/core/config.js", () => ({
  getConfig: () => live.config,
  loadConfig: () => live.config,
}));
vi.mock("../../src/core/logger.js", () => {
  const write = (...line: unknown[]) => void live.logged.push(line);
  return { createModuleLogger: () => ({ info: write, warn: write, error: write, debug: write }) };
});
vi.mock("../../src/services/notifications.js", () => ({
  getNotificationService: () => ({
    sendAlert: async (alert: { title: string }) => void live.alerts.push(alert),
  }),
}));

import { registerSearchConsoleConsent } from "../../src/api/search-console-consent.js";
import { _resetRateLimiter, registerApiSecurity } from "../../src/api/security.js";
import { clients } from "../../src/core/database/schema.js";
import {
  searchConsoleDaily,
  searchConsoleGrants,
} from "../../src/core/database/schema-extensions.js";
import {
  pullSearchConsole,
  searchConsoleSource,
} from "../../src/modules/search-measurement/index.js";
import { run } from "../../src/operations/client.js";
import { connect, liveServicesUnavailable } from "./services.js";

const skip = await liveServicesUnavailable();
const SUFFIX = `gsc-${Date.now()}.example`;
const A = `a.${SUFFIX}`;
const B = `b.${SUFFIX}`;
const READ = "https://www.googleapis.com/auth/webmasters.readonly";

/** One Google: each code stands for a user, who sees one property and can end the consent. */
const google = { sees: new Map<string, string>(), ended: new Set<string>(), calls: [] as string[] };
const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = decodeURIComponent(String(input));
  google.calls.push(url);
  if (url === "https://oauth2.googleapis.com/token") {
    const form = new URLSearchParams(String(init?.body));
    const user = form.get("code") ?? form.get("refresh_token")?.replace("refresh-", "") ?? "";
    if (google.ended.has(user)) return Response.json({ error: "invalid_grant" }, { status: 400 });
    return Response.json({
      access_token: `access-${user}`,
      scope: READ,
      ...(form.has("code") ? { refresh_token: `refresh-${user}` } : {}),
    });
  }
  const user = new Headers(init?.headers).get("authorization")?.replace("Bearer access-", "") ?? "";
  const property = google.sees.get(user);
  if (property === undefined || !url.includes(`/${property}`))
    return Response.json({ error: { errors: [{ reason: "forbidden" }] } }, { status: 403 });
  if (!url.endsWith("/searchAnalytics/query"))
    return Response.json({ siteUrl: property, permissionLevel: "siteRestrictedUser" });
  const { dimensions, startRow } = JSON.parse(String(init?.body));
  const key = { date: "2027-01-01", page: `https://${A}/`, query: "fixture term" }[
    dimensions[0] as "date" | "page" | "query"
  ];
  const rows =
    startRow > 0 ? [] : [{ keys: [key], clicks: 3, impressions: 90, ctr: 1 / 30, position: 8 }];
  return Response.json({ rows });
}) as typeof fetch;

describe.skipIf(skip)("Search Console by consent, on real Postgres", () => {
  let ctx: ReturnType<typeof connect>;
  let app: FastifyInstance;
  const queued: Array<Record<string, unknown>> = [];
  const ids = async () =>
    new Map(
      (
        await ctx.db
          .select()
          .from(clients)
          .where(like(clients.domain, `%${SUFFIX}`))
      ).map((c) => [c.domain, c]),
    );
  const clear = async () => {
    const all = [...(await ids()).values()].map(({ id }) => id);
    if (all.length > 0) {
      await ctx.db.delete(searchConsoleGrants).where(inArray(searchConsoleGrants.clientId, all));
      await ctx.db.delete(searchConsoleDaily).where(inArray(searchConsoleDaily.clientId, all));
    }
    await ctx.db.delete(clients).where(like(clients.domain, `%${SUFFIX}`));
  };
  const stateFor = async (domain: string) =>
    new URL((await run(["search-console-link", domain])).split(": ").at(-1) ?? "").searchParams.get(
      "state",
    ) ?? "";
  const answer = (params: Record<string, string>) =>
    app.inject({ url: `${new URL(REDIRECT).pathname}?${new URLSearchParams(params)}` });
  const pull = async (domain: string) => {
    const client = (await ids()).get(domain);
    if (!client) throw new Error("no fixture client");
    await pullSearchConsole(
      { data: { clientId: client.id, clientDomain: domain, clientConfig: client.config } },
      { source: await searchConsoleSource(client, { fetchImpl }) },
    );
  };

  beforeAll(async () => {
    ctx = connect();
    live.db = ctx.db;
    app = Fastify();
    registerApiSecurity(app);
    await registerSearchConsoleConsent(app, {
      fetchImpl,
      firstRun: async (data) => void queued.push(data),
    });
  });
  beforeEach(async () => {
    await clear();
    _resetRateLimiter();
    google.sees = new Map([
      ["user-a", `sc-domain:${A}`],
      ["user-b", `sc-domain:${B}`],
    ]);
    google.ended.clear();
    for (const list of [google.calls, queued, live.alerts, live.logged]) list.length = 0;
    for (const domain of [A, B]) {
      await run(["add", domain, "Site", "consulting"]);
      await run(["search-performance", domain, "on", `sc-domain:${domain}`]);
    }
  });
  afterAll(async () => {
    await clear();
    await app.close();
    await ctx.pool.end();
  });

  it("goes from the link to stored rows, and nothing of the token is in the log or in clear", async () => {
    const connected = await answer({ state: await stateFor(A), code: "user-a" });
    expect(connected.statusCode).toBe(200);
    expect(connected.headers["cache-control"]).toBe("no-store");
    expect(queued).toMatchObject([{ clientDomain: A }]);

    await pull(A);
    const client = (await ids()).get(A);
    const rows = await ctx.db
      .select()
      .from(searchConsoleDaily)
      .where(inArray(searchConsoleDaily.clientId, [client?.id ?? ""]));
    expect(rows.map(({ dimension, clicks }) => [dimension, clicks]).sort()).toEqual([
      ["page", 3],
      ["query", 3],
      ["total", 3],
    ]);
    const [grant] = await ctx.db.select().from(searchConsoleGrants);
    expect(grant).toMatchObject({ clientId: client?.id, refusedAt: null });
    expect(grant?.workedAt).toBeInstanceOf(Date);
    expect(JSON.stringify([grant, live.logged])).not.toMatch(/refresh-user|access-user|"user-a"/);
  });

  it("connects a client only with a user who sees that client's property", async () => {
    const other = await answer({ state: await stateFor(A), code: "user-b" });
    expect(other.statusCode).toBe(400);
    expect(await ctx.db.select().from(searchConsoleGrants)).toEqual([]);
    expect(queued).toEqual([]);
  });

  it("never reads one client with another's consent", async () => {
    await answer({ state: await stateFor(A), code: "user-a" });
    const all = await ids();
    const [grant] = await ctx.db.select().from(searchConsoleGrants);
    // Even a copied row does not open for the other client.
    await ctx.db
      .insert(searchConsoleGrants)
      .values({ ...grant, clientId: all.get(B)?.id } as typeof searchConsoleGrants.$inferInsert);
    google.calls.length = 0;
    await expect(pull(B)).rejects.toMatchObject({ code: "unauthorized" });
    expect(google.calls).toEqual([]);
  });

  it("refuses a changed link and a declined consent, and asks Google nothing", async () => {
    const state = await stateFor(A);
    const bId = (await ids()).get(B)?.id ?? "";
    const forged = [bId, ...state.split(".").slice(1)].join(".");
    for (const params of [
      { state: forged, code: "user-b" },
      { state: "", code: "user-a" },
      { state, error: "access_denied" },
      { code: "user-a" },
    ] as Array<Record<string, string>>)
      expect((await answer(params)).statusCode).toBe(400);
    expect(google.calls).toEqual([]);
    expect(await ctx.db.select().from(searchConsoleGrants)).toEqual([]);
  });

  it("alarms once when the consent ends, and a new consent repairs it", async () => {
    const used = await stateFor(A);
    await answer({ state: used, code: "user-a" });
    await pull(A);
    google.ended.add("user-a");
    for (const _ of [1, 2]) await expect(pull(A)).rejects.toMatchObject({ code: "unauthorized" });
    expect(live.alerts).toMatchObject([{ clientDomain: A }]);
    const [broken] = await ctx.db.select().from(searchConsoleGrants);
    expect(broken?.refusedAt).toBeInstanceOf(Date);

    google.sees.set("user-a2", `sc-domain:${A}`);
    // The old link stays used, also now.
    const again = await answer({ state: used, code: "user-a2" });
    expect([again.statusCode, again.body.includes("already used")]).toEqual([400, true]);
    expect(await ctx.db.select().from(searchConsoleGrants)).toEqual([broken]);

    expect((await answer({ state: await stateFor(A), code: "user-a2" })).statusCode).toBe(200);
    await pull(A);
    expect((await ctx.db.select().from(searchConsoleGrants))[0]).toMatchObject({
      refusedAt: null,
      alertedAt: null,
    });
  });

  it("alarms when the user loses the property", async () => {
    await answer({ state: await stateFor(A), code: "user-a" });
    google.sees.delete("user-a");
    for (const _ of [1, 2]) await expect(pull(A)).rejects.toMatchObject({ code: "forbidden" });
    expect(live.alerts).toMatchObject([{ clientDomain: A }]);
  });

  it("gives no link for a client whose job is off", async () => {
    await run(["search-performance", A, "off", "current"]);
    await expect(run(["search-console-link", A])).rejects.toThrow("search performance is off");
  });

  it("opens no other route without a key, and limits how often it is asked", async () => {
    expect((await app.inject({ url: `${new URL(REDIRECT).pathname}x` })).statusCode).toBe(401);
    const codes: number[] = [];
    for (let i = 0; i < 12; i++) codes.push((await answer({ state: "x" })).statusCode);
    expect(codes.slice(-2)).toEqual([429, 429]);
  });

  it("is deployed with the address this server answers on", () => {
    const profile = readFileSync(join(process.cwd(), ".l9/deployment.yaml"), "utf8");
    const [, host] = /hostnames:\n\s+- (\S+)/.exec(profile) ?? [];
    expect(profile).toContain(
      `GOOGLE_OAUTH_REDIRECT_URL: https://${host}${new URL(REDIRECT).pathname}`,
    );
  });
});
