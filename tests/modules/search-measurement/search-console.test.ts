/* L9_META
 * layer: test
 * role: module_unit_test
 * status: active
 */

/**
 * Search Console performance: the documented request shape, paging, reporting
 * lag, typed refusals without credential text, and re-run safety. Every
 * response is a fixture served by a fetch double.
 */

import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it, vi } from "vitest";

vi.mock("../../../src/core/logger.js", () => ({
  createModuleLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

import {
  searchConsoleProperty,
  searchConsoleReader,
} from "../../../src/modules/search-measurement/client-config.js";
import { pullSearchConsole } from "../../../src/modules/search-measurement/index.js";
import {
  pacificDate,
  ROW_LIMIT,
  SearchConsoleClient,
  SearchConsoleError,
  type SearchConsoleQuery,
  syncSearchConsolePerformance,
} from "../../../src/modules/search-measurement/search-console.js";
import type {
  SearchConsoleDay,
  SearchConsoleStore,
} from "../../../src/modules/search-measurement/store.js";
import { publicLookup } from "../discoverability/fake-site.js";

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PEM = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const ACCOUNT = JSON.stringify({ client_email: "reader@project.example", private_key: PEM });
const TOKEN = "fixture access token";
const PROPERTY = "sc-domain:site.example";
const NOW = new Date("2026-12-22T11:00:00Z");

const row = (key: string, clicks = 1) => ({
  keys: [key],
  clicks,
  impressions: clicks * 10,
  ctr: 0.1,
  position: 4.5,
});

type Reply = { status?: number; body: unknown };

/** Answers the token exchange, then each analytics request through `answer`. */
function google(
  answer: (body: Record<string, unknown>) => Reply,
  token: Reply = {
    body: { access_token: TOKEN },
  },
) {
  const requests: Array<{ url: string; headers: Headers; body: Record<string, unknown> }> = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    if (url === "https://oauth2.googleapis.com/token") {
      return new Response(JSON.stringify(token.body), { status: token.status ?? 200 });
    }
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    requests.push({ url, headers: new Headers(init.headers), body });
    const reply = answer(body);
    return new Response(JSON.stringify(reply.body), { status: reply.status ?? 200 });
  }) as unknown as typeof fetch;
  const client = new SearchConsoleClient(ACCOUNT, {
    fetchImpl,
    lookup: publicLookup,
    now: () => NOW,
  });
  return { client, requests, fetchImpl };
}

const DAY: SearchConsoleQuery = {
  property: PROPERTY,
  startDate: "2026-12-19",
  endDate: "2026-12-19",
  dimension: "page",
};

async function failure(promise: Promise<unknown>): Promise<SearchConsoleError> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(SearchConsoleError);
  return error as SearchConsoleError;
}

describe("SearchConsoleClient", () => {
  it("asks for finalized web data with the read-only scope", async () => {
    const { requests, fetchImpl } = google(() => ({ body: {} }));
    const spy = vi.fn(fetchImpl);
    const client = new SearchConsoleClient(ACCOUNT, {
      fetchImpl: spy as unknown as typeof fetch,
      lookup: publicLookup,
      now: () => NOW,
    });
    expect(await client.query(DAY)).toEqual([]);
    const assertion =
      new URLSearchParams(String(spy.mock.calls[0]?.[1]?.body)).get("assertion") ?? "";
    const claims = JSON.parse(Buffer.from(assertion.split(".")[1] ?? "", "base64url").toString());
    expect(claims.scope).toBe("https://www.googleapis.com/auth/webmasters.readonly");
    expect(requests[0]?.url).toBe(
      "https://www.googleapis.com/webmasters/v3/sites/sc-domain%3Asite.example/searchAnalytics/query",
    );
    expect(requests[0]?.headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
    expect(requests[0]?.body).toEqual({
      startDate: "2026-12-19",
      endDate: "2026-12-19",
      dimensions: ["page"],
      type: "web",
      dataState: "final",
      rowLimit: 25_000,
      startRow: 0,
    });
  });

  it("pages with startRow until a page is empty", async () => {
    const full = Array.from({ length: ROW_LIMIT }, (_, i) => row(`https://site.example/${i}`));
    const { client, requests } = google((body) => ({
      body: body.startRow === 0 ? { rows: full } : { rows: [row("https://site.example/last")] },
    }));
    const rows = await client.query(DAY);
    expect(rows).toHaveLength(ROW_LIMIT + 1);
    expect(requests.map((r) => r.body.startRow)).toEqual([0, 25_000]);
  });

  it.each([
    [401, "authError", "unauthorized"],
    [403, "forbidden", "forbidden"],
    [403, "quotaExceeded", "rate_limited"],
    [429, "rateLimitExceeded", "rate_limited"],
    [503, "backendError", "unavailable"],
    [400, "invalidParameter", "request_refused"],
  ])(
    "types HTTP %i %s as %s without echoing the response or the credential",
    async (status, reason, code) => {
      const { client } = google(() => ({
        status,
        body: {
          error: { message: `echoed ${TOKEN}`, errors: [{ reason, message: `echoed ${TOKEN}` }] },
        },
      }));
      const error = await failure(client.query(DAY));
      expect(error).toMatchObject({ code, httpStatus: status });
      expect(error.message).toBe(`Search Console refused ${PROPERTY}: HTTP ${status} (${reason})`);
    },
  );

  it("types a refused service account and a missing one", async () => {
    const refused = google(() => ({ body: {} }), {
      status: 400,
      body: { error: "invalid_grant", error_description: `bad ${PEM}` },
    });
    const error = await failure(refused.client.query(DAY));
    expect(error).toMatchObject({ code: "unauthorized", httpStatus: 400 });
    expect(error.message).not.toContain("PRIVATE KEY");
    expect(refused.requests).toEqual([]);

    expect((await failure(new SearchConsoleClient(undefined).query(DAY))).code).toBe(
      "not_configured",
    );
  });

  it("does not quote a token response it cannot parse", async () => {
    const client = new SearchConsoleClient(ACCOUNT, {
      lookup: publicLookup,
      now: () => NOW,
      fetchImpl: (async () => new Response(`{"access_token": ${TOKEN}`)) as unknown as typeof fetch,
    });
    const error = await failure(client.query(DAY));
    expect(error.message).toBe(
      "Search Console authentication failed: token exchange returned no access_token",
    );
  });

  it("does not blame the credential when Google cannot be reached", async () => {
    const client = new SearchConsoleClient(ACCOUNT, {
      lookup: publicLookup,
      now: () => NOW,
      fetchImpl: (async () => {
        throw new TypeError("fetch failed");
      }) as unknown as typeof fetch,
    });
    expect((await failure(client.query(DAY))).code).toBe("unavailable");
  });
});

class MemoryStore implements SearchConsoleStore {
  readonly days = new Map<string, SearchConsoleDay>();
  saves = 0;
  async completeDays(clientId: string, property: string) {
    return new Set(
      [...this.days.values()]
        .filter((d) => d.clientId === clientId && d.property === property)
        .map((d) => d.date),
    );
  }
  async saveDay(day: SearchConsoleDay) {
    this.saves++;
    this.days.set(`${day.clientId}|${day.property}|${day.date}`, day);
  }
}

describe("syncSearchConsolePerformance", () => {
  /** Google has finalized data for these days only; any other day is simply absent. */
  const finalized = (dates: string[]) =>
    google((body) => {
      if (body.startRow !== 0) return { body: {} };
      const dimension = (body.dimensions as string[])[0];
      if (dimension === "date") return { body: { rows: dates.map((d) => row(d, 5)) } };
      return {
        body: { rows: [row(dimension === "page" ? "https://site.example/" : "roof repair", 5)] },
      };
    });
  const sync = (client: SearchConsoleClient, store: SearchConsoleStore, clientId = "c-1") =>
    syncSearchConsolePerformance({
      clientId,
      property: PROPERTY,
      source: client,
      store,
      now: NOW,
    });

  it("stores each finalized day once and only fetches a late day when it arrives", async () => {
    const store = new MemoryStore();
    const first = await sync(finalized(["2026-12-18", "2026-12-19"]).client, store);
    expect(first).toEqual({ availableDays: 2, storedDays: ["2026-12-18", "2026-12-19"] });
    expect(store.days.get(`c-1|${PROPERTY}|2026-12-19`)).toMatchObject({
      total: { clicks: 5, impressions: 50 },
      pages: [{ key: "https://site.example/", clicks: 5 }],
      queries: [{ key: "roof repair", clicks: 5 }],
    });

    const late = finalized(["2026-12-18", "2026-12-19", "2026-12-20"]);
    expect((await sync(late.client, store)).storedDays).toEqual(["2026-12-20"]);
    const fetched = late.requests.filter((r) => (r.body.dimensions as string[])[0] !== "date");
    expect(new Set(fetched.map((r) => r.body.startDate))).toEqual(new Set(["2026-12-20"]));

    const again = finalized(["2026-12-18", "2026-12-19", "2026-12-20"]);
    expect((await sync(again.client, store)).storedDays).toEqual([]);
    expect(store.saves).toBe(3);
  });

  it("stores nothing, and invents no zero, for a property without data", async () => {
    const store = new MemoryStore();
    expect(await sync(finalized([]).client, store)).toEqual({ availableDays: 0, storedDays: [] });
    expect(store.days.size).toBe(0);
  });

  it("does not take another client's stored days for its own", async () => {
    const store = new MemoryStore();
    await sync(finalized(["2026-12-19"]).client, store, "c-1");
    expect((await sync(finalized(["2026-12-19"]).client, store, "c-2")).storedDays).toEqual([
      "2026-12-19",
    ]);
  });

  it("asks by Google's Pacific day, not the UTC one", () => {
    expect(pacificDate(new Date("2026-12-22T07:59:00Z"))).toBe("2026-12-21");
    expect(pacificDate(new Date("2026-12-22T08:00:00Z"))).toBe("2026-12-22");
  });
});

describe("serp:pull-search-console per client", () => {
  const source = () => ({ query: vi.fn(async () => []) });
  const data = (capabilities?: Record<string, unknown>) => ({
    clientId: "c-1",
    clientDomain: "site.example",
    clientConfig: { discoverability: { capabilities } },
  });

  it.each([[undefined], [{}], [{ search_performance: "true" }], [{ verify: true, submit: true }]])(
    "makes no call unless search_performance is exactly true (%j)",
    async (capabilities) => {
      const s = source();
      await pullSearchConsole(
        { data: data(capabilities) },
        { source: s, store: new MemoryStore() },
      );
      expect(s.query).not.toHaveBeenCalled();
    },
  );

  it("runs for a client that has it on", async () => {
    const s = source();
    await pullSearchConsole(
      { data: data({ search_performance: true }) },
      { source: s, store: new MemoryStore(), now: () => NOW },
    );
    expect(s.query).toHaveBeenCalledWith({
      property: "https://site.example/",
      startDate: "2026-11-24",
      endDate: "2026-12-22",
      dimension: "date",
    });
  });

  it("asks nothing when the reading account is not of the client's own domain", async () => {
    const s = source();
    const { clientConfig, ...rest } = data({ search_performance: true });
    const discoverability = {
      ...clientConfig.discoverability,
      search_console_reader: "a@other.example",
    };
    const job = { ...rest, clientConfig: { discoverability } };
    await expect(
      pullSearchConsole({ data: job }, { source: s, store: new MemoryStore() }),
    ).rejects.toMatchObject({ code: "property_refused" });
    expect(s.query).not.toHaveBeenCalled();
  });

  it("takes the reading account from the operator's block only, never from a site spec", () => {
    const reader = (block: Record<string, unknown>) =>
      searchConsoleReader("www.Site.example", { discoverability: block });
    const search_console_reader = "Reports@site.example";
    expect(reader({ search_console_reader })).toEqual({ reader: search_console_reader });
    expect(reader({ site_spec: { search_console_reader } })).toEqual({ reader: null });
    for (const bad of ["a@site.example.evil.example", "a@b@site.example", "site.example", 7])
      expect(reader({ search_console_reader: bad })).toHaveProperty("refused");
    expect(searchConsoleReader("site.example", null)).toEqual({ reader: null });
  });

  it("takes the operator's property first, then the site spec's, then the origin", () => {
    const site_spec = { search_console_property: "sc-domain:spec.example" };
    expect(
      searchConsoleProperty("site.example", {
        discoverability: { search_console_property: PROPERTY, site_spec },
      }),
    ).toBe(PROPERTY);
    expect(searchConsoleProperty("site.example", { discoverability: { site_spec } })).toBe(
      "sc-domain:spec.example",
    );
    expect(searchConsoleProperty("site.example", null)).toBe("https://site.example/");
  });
});
