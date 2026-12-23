/* L9_META
 * layer: test
 * role: module_unit_test
 * status: active
 */

/** The SQL the stores send, captured from a driver double. No database is reached. */

import { drizzle } from "drizzle-orm/node-postgres";
import { describe, expect, it } from "vitest";
import {
  DrizzleReferringDomainStore,
  DrizzleSearchConsoleStore,
} from "../../../src/modules/search-measurement/store.js";

function database() {
  const statements: Array<{ text: string; values: unknown[] }> = [];
  const client = {
    query: async (query: string | { text: string }, values: unknown[] = []) => {
      statements.push({ text: typeof query === "string" ? query : query.text, values });
      return { rows: [], rowCount: 0 };
    },
  };
  return { db: drizzle(client as never), statements };
}

const CLIENT = "33333333-3333-3333-3333-333333333333";
const row = (key: string, clicks = 1) => ({ key, clicks, impressions: 10, ctr: 0.1, position: 3 });
const day = (over: object = {}) => ({
  clientId: CLIENT,
  property: "sc-domain:site.example",
  date: "2026-12-19",
  total: row("2026-12-19", 7),
  pages: [row("https://site.example/")],
  queries: [row("roof repair")],
  fetchedAt: new Date("2026-12-22T11:00:00Z"),
  ...over,
});

describe("search_console_daily writes", () => {
  it("upserts a whole day in one transaction on client, property, date, dimension and key", async () => {
    const { db, statements } = database();
    await new DrizzleSearchConsoleStore(db).saveDay(day());
    expect(statements.map((s) => s.text.split(" ")[0])).toEqual(["begin", "insert", "commit"]);
    expect(statements[1]?.text).toContain(
      'on conflict ("client_id","property","date","dimension","key_hash") do update set "clicks" = excluded.clicks',
    );
    const values = statements[1]?.values ?? [];
    expect(values.filter((v) => v === "page" || v === "query" || v === "total")).toEqual([
      "page",
      "query",
      "total",
    ]);
  });

  it("writes in bounded statements, the total last, so its presence means the day is complete", async () => {
    const { db, statements } = database();
    const pages = Array.from({ length: 2500 }, (_, i) => row(`https://site.example/${i}`));
    await new DrizzleSearchConsoleStore(db).saveDay(day({ pages }));
    const inserts = statements.filter((s) => s.text.startsWith("insert"));
    expect(inserts).toHaveLength(3);
    expect(inserts.map((s) => s.values.includes("total"))).toEqual([false, false, true]);
    for (const insert of inserts) expect(insert.values.length).toBeLessThan(65_535);
  });

  it("sends a key repeated across result pages once", async () => {
    const { db, statements } = database();
    await new DrizzleSearchConsoleStore(db).saveDay(
      day({ pages: [row("https://site.example/", 1), row("https://site.example/", 2)] }),
    );
    expect(statements[1]?.values.filter((v) => v === "https://site.example/")).toHaveLength(1);
  });

  it("reads completeness for one client and property only", async () => {
    const { db, statements } = database();
    await new DrizzleSearchConsoleStore(db).completeDays(
      CLIENT,
      "sc-domain:site.example",
      "2026-11-24",
    );
    expect(statements[0]?.values).toEqual([
      CLIENT,
      "sc-domain:site.example",
      "total",
      "2026-11-24",
    ]);
  });
});

describe("referring_domain_snapshots writes", () => {
  it("never overwrites a stored day", async () => {
    const { db, statements } = database();
    await new DrizzleReferringDomainStore(db).save({
      clientId: CLIENT,
      target: "site.example",
      snapshotDate: "2026-12-20",
      referringDomains: 12,
      backlinks: null,
      domainRank: 40,
      observedAt: new Date("2026-12-20T12:00:00Z"),
    });
    expect(statements[0]?.text).toMatch(/on conflict do nothing$/);
  });
});
