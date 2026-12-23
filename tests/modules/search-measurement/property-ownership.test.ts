/* L9_META
 * layer: test
 * role: module_unit_test
 * status: active
 */

/** A site spec may name any property; only the client's own may be read or written. */

import { drizzle } from "drizzle-orm/node-postgres";
import { beforeEach, describe, expect, it, vi } from "vitest";

const database = vi.hoisted(() => ({
  statements: [] as Array<{ text: string; values: unknown[] }>,
  rows: [] as unknown[][],
}));
vi.mock("../../../src/core/logger.js", () => ({
  createModuleLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock("../../../src/core/database/index.js", async () => {
  const db = drizzle({
    query: async (query: { text: string }, values: unknown[] = []) => {
      database.statements.push({ text: query.text, values });
      return { rows: database.rows, rowCount: database.rows.length };
    },
  } as never);
  return { schema: await import("../../../src/core/database/schema.js"), getDb: () => db };
});

import { pullSearchConsole } from "../../../src/modules/search-measurement/index.js";
import {
  anotherClientOwnsHost,
  propertyOwnership,
  verifyPropertyOwnership,
} from "../../../src/modules/search-measurement/property-ownership.js";
import { clientConfig } from "../discoverability/fake-site.js";

const config = clientConfig({ aliases: ["Shop.example", "old.site.example"] });
const client = { id: "c-1", domain: "www.site.example", config };

beforeEach(() => {
  database.statements.length = 0;
  database.rows = [];
});

describe("propertyOwnership", () => {
  it.each([
    ["sc-domain:site.example", "domain"],
    ["https://site.example/", "domain"],
    ["https://www.site.example/", "domain"],
    ["http://WWW.Site.example/blog/", "domain"],
    ["https://shop.example/", "alias"],
    ["sc-domain:shop.example", "alias"],
    ["https://old.site.example/", "alias"],
  ])("accepts %s by %s", (property, via) => {
    expect(propertyOwnership(property, client)).toMatchObject({ owned: true, via });
  });

  it.each([
    "sc-domain:other.example",
    "https://other.example/",
    // Look-alikes of the client's own host.
    "https://notsite.example/",
    "https://site.example.evil.test/",
    "sc-domain:site.example.evil.test",
    "https://site.example@evil.test/",
    "https://evil.test/site.example/",
    "https://evil.test/?https://site.example/",
    "https://site.example:8443/",
    // Another host, though related: a subdomain, a parent, an alias's subdomain.
    "https://blog.site.example/",
    "sc-domain:example",
    "sc-domain:www.shop.example",
    // Not a property.
    "site.example",
    "SC-DOMAIN:site.example",
    "sc-domain:https://site.example/",
    "sc-domain:site.example/",
    "ftp://site.example/",
    "",
  ])("refuses %j with a reason", (property) => {
    const result = propertyOwnership(property, client);
    expect(result).toEqual({
      owned: false,
      reason: expect.stringContaining(JSON.stringify(property)),
    });
  });

  it("refuses the parent domain of a client that lives on a subdomain", () => {
    const tenant = { domain: "tenant.agency.example", config: {} };
    expect(propertyOwnership("sc-domain:agency.example", tenant).owned).toBe(false);
    expect(propertyOwnership("sc-domain:tenant.agency.example", tenant).owned).toBe(true);
  });

  it("trusts no alias from a site spec that does not validate", () => {
    const broken = { discoverability: { aliases: ["shop.example"] } };
    expect(
      propertyOwnership("https://shop.example/", { domain: "site.example", config: broken }).owned,
    ).toBe(false);
  });
});

describe("verifyPropertyOwnership", () => {
  it("refuses an alias that is another client's domain", async () => {
    database.rows = [["c-2"]];
    expect(await verifyPropertyOwnership("https://shop.example/", client)).toEqual({
      owned: false,
      reason: "the alias shop.example belongs to another registered client",
    });
    database.rows = [];
    expect((await verifyPropertyOwnership("https://shop.example/", client)).owned).toBe(true);
  });

  it("asks about other clients only, and about hosts below a domain property", async () => {
    await anotherClientOwnsHost({ clientId: "c-1", host: "shop.example", coversSubdomains: false });
    await anotherClientOwnsHost({ clientId: "c-1", host: "shop.example", coversSubdomains: true });
    expect(database.statements[0]?.text).toContain('"clients"."id" <> $1');
    expect(database.statements.map((s) => s.values)).toEqual([
      ["c-1", "shop.example", "www.shop.example", 1],
      ["c-1", "shop.example", "www.shop.example", "%.shop.example", 1],
    ]);
  });

  it("needs no lookup for the client's own domain", async () => {
    await verifyPropertyOwnership("sc-domain:site.example", client);
    expect(database.statements).toEqual([]);
  });
});

describe("serp:pull-search-console", () => {
  it("asks Google nothing for a property that is not the client's", async () => {
    const source = { query: vi.fn(async () => []) };
    const discoverability = {
      ...config.discoverability,
      capabilities: { search_performance: true },
      search_console_property: "sc-domain:other.example",
    };
    const data = {
      clientId: "c-1",
      clientDomain: "site.example",
      clientConfig: { discoverability },
    };
    await expect(pullSearchConsole({ data }, { source, store: {} as never })).rejects.toMatchObject(
      {
        code: "property_refused",
        message: expect.stringContaining('"sc-domain:other.example" is not on the client\'s own'),
      },
    );
    expect(source.query).not.toHaveBeenCalled();
  });
});
