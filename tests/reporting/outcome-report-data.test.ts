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

const CLIENT = "33333333-3333-3333-3333-333333333333";
const KEY = "phx_fixture client key";
const statements = vi.hoisted(() => [] as Array<{ text: string; values: unknown[] }>);
const http = vi.hoisted(() => ({ post: vi.fn() }));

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
      statements.push({ text: query.text, values });
      const rows = query.text.includes('from "clients"')
        ? [[CLIENT, "Site", "www.site.example", {}, "7", KEY]]
        : [];
      return { rows, rowCount: rows.length };
    },
  };
  const db = drizzle(client as never);
  return { schema: { ...base, ...ext }, getDb: () => db };
});

import { loadOutcomeReportInput } from "../../src/reporting/outcome-report-data.js";

const period = { from: new Date("2026-12-14T00:00:00Z"), to: new Date("2026-12-21T00:00:00Z") };

beforeEach(() => {
  statements.length = 0;
  http.post.mockReset();
  http.post.mockResolvedValue({ data: { results: [[2, 40]] } });
});

describe("loadOutcomeReportInput", () => {
  it("scopes every statement to the client and keeps the PostHog key out of the input", async () => {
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

  it("reads the client's own property for the period and the equally long window before it", async () => {
    await loadOutcomeReportInput(CLIENT, period);
    const search = statements.filter((s) => s.text.includes('from "search_console_daily"'));
    expect(search.map((s) => s.values)).toEqual([
      [CLIENT, "https://www.site.example/", "total", "2026-12-07", "2026-12-20"],
      [CLIENT, "https://www.site.example/", "page", "2026-12-14", "2026-12-20", 10],
      [CLIENT, "https://www.site.example/", "query", "2026-12-14", "2026-12-20", 10],
    ]);
    const domains = statements.find((s) => s.text.includes('from "referring_domain_snapshots"'));
    expect(domains?.values).toEqual([CLIENT, "site.example", "2026-12-20", 26]);
  });
});
