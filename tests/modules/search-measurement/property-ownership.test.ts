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
    ["https://site.example/@team/", "domain"],
    ["https://blog.site.example/", "subdomain"],
    ["sc-domain:blog.site.example", "subdomain"],
    ["https://shop.example/", "alias"],
    ["sc-domain:shop.example", "alias"],
    ["https://old.site.example/", "subdomain"],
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
    "https://user@site.example/",
    "https://@site.example:8443/",
    "https://evil.test/site.example/",
    "https://evil.test/?https://site.example/",
    "https://site.example:8443/",
    // Another host, though related: a parent, an alias's subdomain.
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
  type Owner = { id: string; domain: string; config: unknown };
  const SELF = ["c-1", "www.site.example", { canonicalClientId: "site" }];
  const owned = async (property: string, others: unknown[][], as: Owner = client) => {
    database.rows = [SELF, ...others];
    return (await verifyPropertyOwnership(property, as)).owned;
  };
  const other = (domain: string, canonicalClientId = "other") => [
    ["c-2", domain, { canonicalClientId }],
  ];

  it("refuses an alias that is another client's domain", async () => {
    database.rows = [SELF, ...other("shop.example")];
    expect(await verifyPropertyOwnership("https://shop.example/", client)).toEqual({
      owned: false,
      reason: "the alias shop.example belongs to another registered client",
    });
    expect(await owned("https://shop.example/", other("unrelated.example"))).toBe(true);
  });

  it.each([
    "https://shop.example",
    "Shop.Example.",
    "shop.example/",
    "shop.example:443",
    "www.shop.example",
  ])("recognises another client however its domain was stored (%s)", async (stored) => {
    expect(await owned("https://shop.example/", other(stored))).toBe(false);
  });

  it("refuses a host below another client's domain", async () => {
    const as = { ...client, config: clientConfig({ aliases: ["blog.victim.example"] }) };
    for (const property of ["https://blog.victim.example/", "sc-domain:blog.victim.example"]) {
      expect(await owned(property, other("victim.example"), as)).toBe(false);
      expect(await owned(property, other("notvictim.example"), as)).toBe(true);
    }
  });

  it("refuses a domain property that would cover another client's subdomain", async () => {
    const tenant = other("tenant.site.example");
    expect(await owned("sc-domain:site.example", tenant)).toBe(false);
    expect(await owned("https://site.example/", tenant)).toBe(true);
    expect(await owned("https://tenant.site.example/", tenant)).toBe(false);
    expect(await owned("https://blog.site.example/", tenant)).toBe(true);
  });

  it("lets a client on an agency's subdomain use its own part, and not the agency's", async () => {
    const as = { id: "c-1", domain: "tenant.agency.example", config: {} };
    const agency = other("agency.example");
    expect(await owned("sc-domain:tenant.agency.example", agency, as)).toBe(true);
    expect(await owned("https://shop.tenant.agency.example/", agency, as)).toBe(true);
    expect(await owned("sc-domain:agency.example", agency, as)).toBe(false);
  });

  it("treats rows with the same canonical client id as one client", async () => {
    expect(await owned("sc-domain:site.example", other("shop.site.example", "site"))).toBe(true);
  });

  it("needs no lookup for the client's exact host", async () => {
    await verifyPropertyOwnership("https://site.example/", client);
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
