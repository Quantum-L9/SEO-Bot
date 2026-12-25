/* L9_META
 * layer: test
 * role: module_unit_test
 * status: active
 */

/**
 * The report loader's SQL and its PostHog read, captured from doubles: every
 * statement is scoped to the client, and the PostHog key never reaches the
 * report input.
 */

import { drizzle } from "drizzle-orm/node-postgres";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { withProps } from "../support/with-props.js";

const CLIENT = "33333333-3333-3333-3333-333333333333";
const KEY = "phx_fixture client key";
const statements = vi.hoisted(() => [] as Array<{ text: string; values: unknown[] }>);
const http = vi.hoisted(() => ({ post: vi.fn() }));
/** Rows by a fragment of the statement; `failure` throws for a table, as Postgres would. */
const database = vi.hoisted(() => ({
  totals: [] as unknown[][],
  snapshot: undefined as { id: string; metadata: unknown } | undefined,
  failure: undefined as { table: string; code: string; message: string } | undefined,
  /** status, error, started at */
  lastPull: undefined as unknown[] | undefined,
}));

vi.mock("axios", () => ({ default: { post: http.post, isAxiosError: () => false } }));
vi.mock("../../src/core/logger.js", () => ({
  createModuleLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock("../../src/core/config.js", () => ({
  getConfig: () => ({
    POSTHOG_API_URL: "http://posthog.test",
    POSTHOG_PERSONAL_API_KEY: "shared fixture key",
  }),
}));
vi.mock("../../src/core/database/index.js", async () => {
  const base = await import("../../src/core/database/schema.js");
  const ext = await import("../../src/core/database/schema-extensions.js");
  const client = {
    query: async (query: { text: string }, values: unknown[] = []) => {
      const { text } = query;
      statements.push({ text, values });
      const { failure, snapshot } = database;
      if (failure && text.includes(`from "${failure.table}"`)) {
        throw withProps(new Error(failure.message), { code: failure.code });
      }
      let rows: unknown[][] = [];
      if (text.includes('from "clients"')) {
        rows = [[CLIENT, "Site", "www.site.example", {}, "7", KEY]];
      } else if (text.includes('from "search_console_daily"') && values.includes("total")) {
        rows = database.totals;
      } else if (values.includes("serp:pull-search-console")) {
        rows = database.lastPull ? [database.lastPull] : [];
      } else if (values.includes("behavior:pull-engagement:coverage")) {
        rows = [];
      } else if (text.startsWith("select") && text.includes('from "job_executions"')) {
        rows = snapshot ? [[snapshot.id, snapshot.metadata]] : [];
      } else if (text.startsWith("insert")) {
        const metadata = values.find((v) => String(v).startsWith("{"));
        database.snapshot = { id: "snap-1", metadata: JSON.parse(String(metadata)) };
      } else if (text.startsWith("update") && snapshot) {
        const metadata = JSON.parse(String(values[0]));
        // The guard: the row must still hold the failures this repair read.
        const held = JSON.stringify(
          (snapshot.metadata as { failedSections: unknown }).failedSections,
        );
        if (values.includes(held)) {
          database.snapshot = { ...snapshot, metadata };
          rows = [[snapshot.id]];
        }
      }
      return { rows, rowCount: rows.length };
    },
  };
  const db = drizzle(client as never);
  const intel = await import("../../src/core/database/schema-intelligence.js");
  return { schema: { ...base, ...ext, ...intel }, getDb: () => db };
});

import {
  loadOutcomeReportInput,
  persistOutcomeSnapshot,
} from "../../src/reporting/outcome-report-data.js";

const period = { from: new Date("2026-12-14T00:00:00Z"), to: new Date("2026-12-21T00:00:00Z") };

beforeEach(() => {
  statements.length = 0;
  database.totals = [];
  database.snapshot = undefined;
  database.failure = undefined;
  database.lastPull = undefined;
  http.post.mockReset();
  http.post.mockResolvedValue({ data: { results: [[2, 40]] } });
});

describe("loadOutcomeReportInput", () => {
  it("scopes every statement to the client and keeps the PostHog key out of the input", async () => {
    database.totals = [["2026-12-17", 5, 100, 4]];
    const input = await loadOutcomeReportInput(CLIENT, period);
    expect(statements.length).toBeGreaterThan(9);
    for (const s of statements) expect(s.values, s.text).toContain(CLIENT);
    expect(input?.leadAttempts).toEqual({
      status: "ok",
      attempts: 2,
      pageviews: 40,
      host: "site.example",
    });
    expect(http.post.mock.calls[0]?.[2].headers.Authorization).toBe(`Bearer ${KEY}`);
    expect(JSON.stringify(input)).not.toContain(KEY);
  });

  it("reads the client's own property, and the top rows of the latest finalized days", async () => {
    // Thursday is the last finalized day of the week.
    database.totals = [["2026-12-17", 5, 100, 4]];
    await loadOutcomeReportInput(CLIENT, period);
    const search = statements.filter((s) => s.text.includes('from "search_console_daily"'));
    expect(search.map((s) => s.values)).toEqual([
      [CLIENT, "https://www.site.example/", "total", "2026-12-01", "2026-12-20"],
      [CLIENT, "https://www.site.example/", "page", "2026-12-11", "2026-12-17", 10],
      [CLIENT, "https://www.site.example/", "query", "2026-12-11", "2026-12-17", 10],
      // Days as long as a pull reads.
      [CLIENT, "https://www.site.example/", "page", "query", "2026-12-11", "2026-12-17", 50_000],
    ]);
    const domains = statements.find((s) => s.text.includes('from "referring_domain_snapshots"'));
    expect(domains?.values).toEqual([CLIENT, "site.example", "2026-12-20", 26]);
  });
});

describe("a Search Console pull that failed", () => {
  it.each([
    ["failed", { at: "2026-12-20T11:00:00.000Z", error: "Search Console refused: HTTP 403" }],
    ["completed", null],
  ])("is reported when the newest one %s", async (status, expected) => {
    database.lastPull = [status, "Search Console refused: HTTP 403", "2026-12-20 11:00:00"];
    const input = await loadOutcomeReportInput(CLIENT, period);
    expect(input?.searchConsole).toMatchObject({ lastFailure: expected });
  });
});

describe("a database without migration 0007", () => {
  const missing = (table: string) => ({
    table,
    code: "42P01",
    message: `relation "${table}" does not exist`,
  });

  it.each([
    ["search_console_daily", "searchConsole", "referringDomains"],
    ["referring_domain_snapshots", "referringDomains", "searchConsole"],
  ] as const)("without %s only %s is empty, naming the migration", async (table, gone, kept) => {
    database.failure = missing(table);
    const input = await loadOutcomeReportInput(CLIENT, period);
    expect(input?.[gone]).toEqual({
      unavailable: `the table ${table} does not exist. Apply migration 0007_search_measurement.`,
      retry: true,
    });
    expect(input?.[kept]).not.toHaveProperty("unavailable");
    expect(input?.leadAttempts.status).toBe("ok");
  });

  it("still fails for another error on that table, and for another missing table", async () => {
    database.failure = {
      table: "search_console_daily",
      code: "42501",
      message: 'permission denied for table "search_console_daily"',
    };
    await expect(loadOutcomeReportInput(CLIENT, period)).rejects.toThrow();
    database.failure = missing("serp_rankings");
    await expect(loadOutcomeReportInput(CLIENT, period)).rejects.toThrow();
  });
});

describe("persistOutcomeSnapshot", () => {
  const MONDAY = new Date("2026-12-21T07:00:00Z");
  const TUESDAY = new Date("2026-12-22T07:00:00Z");
  const writes = () => statements.filter((s) => /^(insert|update)/.test(s.text));
  const stored = () =>
    database.snapshot?.metadata as {
      report: { leads: { status: string; data: unknown }; generatedAt: string };
      markdown: string;
      failedSections: string[];
    };

  it("fills in leads after PostHog was down, once, and leaves the rest as stored", async () => {
    http.post.mockRejectedValueOnce(new Error("down"));
    expect(await persistOutcomeSnapshot(CLIENT, period, MONDAY)).toEqual({
      created: true,
      repaired: [],
    });
    expect(stored()).toMatchObject({
      report: { leads: { status: "no_data" } },
      failedSections: ["leads"],
    });

    const repair = () => persistOutcomeSnapshot(CLIENT, period, TUESDAY, { repairOnly: true });
    expect(await repair()).toEqual({ created: false, repaired: ["leads"] });
    expect(stored()).toMatchObject({
      report: {
        leads: { status: "ok", data: { formSubmitAttempts: 2 } },
        generatedAt: MONDAY.toISOString(),
      },
      failedSections: [],
    });
    expect(stored().markdown).toContain("Lead form submit attempts: 2.");

    statements.length = 0;
    http.post.mockClear();
    expect(await repair()).toEqual({ created: false, repaired: [] });
    expect(statements).toHaveLength(1);
    expect(http.post).not.toHaveBeenCalled();
  });

  it("writes nothing while the section still fails", async () => {
    http.post.mockRejectedValue(new Error("down"));
    await persistOutcomeSnapshot(CLIENT, period, MONDAY);
    statements.length = 0;
    expect(await persistOutcomeSnapshot(CLIENT, period, TUESDAY, { repairOnly: true })).toEqual({
      created: false,
      repaired: [],
    });
    expect(writes()).toEqual([]);
    expect(stored().failedSections).toEqual(["leads"]);
  });

  it("creates no report on a repair run", async () => {
    await persistOutcomeSnapshot(CLIENT, period, TUESDAY, { repairOnly: true });
    expect(writes()).toEqual([]);
    expect(http.post).not.toHaveBeenCalled();
  });
});
