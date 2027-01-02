/* L9_META
 * layer: test
 * role: live_integration_test
 * status: active
 */

/** The operator's client commands against real Postgres: what they write, and what they leave alone. */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { eq, like } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const live = vi.hoisted(() => ({ db: undefined as unknown }));
vi.mock("../../src/core/database/index.js", async () => {
  const base = await import("../../src/core/database/schema.js");
  return { schema: base, getDb: () => live.db, closeDb: async () => {} };
});

import { clients } from "../../src/core/database/schema.js";
import {
  measurementEnabled,
  SEARCH_PERFORMANCE_CAPABILITY,
  searchConsoleProperty,
} from "../../src/modules/search-measurement/client-config.js";
import { run } from "../../src/operations/client.js";
import { connect, liveServicesUnavailable } from "./services.js";

const skip = await liveServicesUnavailable();
const SUFFIX = `op-${Date.now()}.example`;
const DOMAIN = `site.${SUFFIX}`;

describe.skipIf(skip)("client operations on real Postgres", () => {
  let ctx: ReturnType<typeof connect>;
  const row = async (domain = DOMAIN) =>
    (await ctx.db.select().from(clients).where(eq(clients.domain, domain)))[0];
  const clear = () => ctx.db.delete(clients).where(like(clients.domain, `%${SUFFIX}`));

  beforeAll(() => {
    ctx = connect();
    live.db = ctx.db;
  });
  beforeEach(async () => {
    await clear();
    await run(["add", `https://www.${DOMAIN}/`, "Site & Co", "consulting"]);
  });
  afterAll(async () => {
    await clear();
    await ctx.pool.end();
  });

  it("adds an active client with the job off, and changes nothing the second time", async () => {
    const added = await row();
    expect(added).toMatchObject({ name: "Site & Co", active: true });
    expect(measurementEnabled(added.config, SEARCH_PERFORMANCE_CAPABILITY)).toBe(false);

    expect(await run(["add", DOMAIN, "Other", "roofing"])).toContain("already a client");
    expect(await row()).toEqual(added);
  });

  it("starts the paid lookups with search terms, and stops them with none", async () => {
    expect((await row()).config).toMatchObject({ targetKeywords: [] });
    const set = (priority: string, terms: string, confirm = "yes") =>
      run(["target-keywords", DOMAIN, priority, terms, confirm]);

    await run(["search-performance", DOMAIN, "on", "current", "current"]);
    const before = (await row()).config as Record<string, unknown>;
    const preview = await set("high", "roof repair, metal roofing", "no");
    expect(preview).toMatch(/^PREVIEW, nothing changed\. .*2 terms, priority high/);
    expect(preview).toMatch(/Cost at most: 0\.01 USD a day, .* Limits in force for this site: /);
    expect((await row()).config).toEqual(before);

    expect(await set("high", "Roof  Repair, metal roofing,roof repair")).toContain("2 terms");
    expect((await row()).config).toEqual({
      ...before,
      targetKeywords: [
        { keyword: "roof repair", priority: "high" },
        { keyword: "metal roofing", priority: "high" },
      ],
    });
    expect(await set("medium", "none", "no")).toContain("paid lookups are off");
    expect((await row()).config).toEqual(before);
  });

  it("refuses terms it cannot use, or that are not the operator's to set, and writes nothing", async () => {
    const before = await row();
    const set = (domain: string, priority: string, terms: string) =>
      run(["target-keywords", domain, priority, terms, "yes"]);
    await expect(set(DOMAIN, "urgent", "crm")).rejects.toThrow("usage:");
    await expect(set(DOMAIN, "high", "crm,,revops")).rejects.toThrow("usage:");
    await expect(set(`none.${SUFFIX}`, "high", "crm")).rejects.toThrow("is not a client");
    expect(await row()).toEqual(before);

    const where = eq(clients.domain, DOMAIN);
    await ctx.db.update(clients).set({ active: false }).where(where);
    await expect(set(DOMAIN, "high", "crm")).rejects.toThrow("not an active client");
    await expect(set(DOMAIN, "high", "none")).resolves.toContain("off");
    const config = { targetKeywords: [{ keyword: "a" }], website_factory_handoff: {} };
    await ctx.db.update(clients).set({ active: true, config }).where(where);
    await expect(set(DOMAIN, "high", "crm")).rejects.toThrow("Website-Bot's handoff");
    expect((await row()).config).toEqual(config);
  });

  it("turns the job on for the named property and keeps every other setting", async () => {
    const discoverability = { mode: "x", capabilities: { verify: true } };
    await ctx.db
      .update(clients)
      .set({ config: { targetKeywords: ["a"], discoverability } })
      .where(eq(clients.domain, DOMAIN));

    await run(["search-performance", DOMAIN, "on", `sc-domain:${DOMAIN}`, "current"]);
    const { config } = await row();
    expect(config).toEqual({
      targetKeywords: ["a"],
      discoverability: {
        mode: "x",
        search_console_property: `sc-domain:${DOMAIN}`,
        capabilities: { verify: true, search_performance: true },
      },
    });
    expect(measurementEnabled(config, SEARCH_PERFORMANCE_CAPABILITY)).toBe(true);

    await run(["search-performance", DOMAIN, "off", "current", "current"]);
    const off = (await row()).config;
    expect(measurementEnabled(off, SEARCH_PERFORMANCE_CAPABILITY)).toBe(false);
    expect(searchConsoleProperty(DOMAIN, off)).toBe(`sc-domain:${DOMAIN}`);
  });

  it("refuses another host's property, an unknown client and an inactive one, and writes nothing", async () => {
    const before = await row();
    const on = (domain: string, property: string) =>
      run(["search-performance", domain, "on", property, "current"]);
    await expect(on(DOMAIN, "https://someone-else.example/")).rejects.toThrow("property refused");
    await expect(on(`none.${SUFFIX}`, "current")).rejects.toThrow("is not a client");
    expect(await row()).toEqual(before);

    await ctx.db.update(clients).set({ active: false }).where(eq(clients.domain, DOMAIN));
    await expect(on(DOMAIN, "current")).rejects.toThrow("not an active client");
    await expect(
      run(["search-performance", DOMAIN, "off", "current", "current"]),
    ).resolves.toContain("off");
  });

  it("reads as a user of the client's own domain only, keeps that user until told otherwise, and never repeats the address", async () => {
    const reader = `reports@${DOMAIN}`;
    const set = (state: string, as: string) =>
      run(["search-performance", DOMAIN, state, `sc-domain:${DOMAIN}`, as]);
    const stored = async () =>
      ((await row()).config as { discoverability: Record<string, unknown> }).discoverability;
    await ctx.db.update(clients).set({ config: {} }).where(eq(clients.domain, DOMAIN));

    const answer = await set("on", reader);
    expect(answer).toContain("read as a user of its domain");
    expect(answer).not.toContain(reader);
    await set("off", "current");
    expect(await stored()).toMatchObject({ search_console_reader: reader });

    const before = await row();
    for (const other of ["reports@someone-else.example", `reports@sub.${DOMAIN}`, "reports"])
      await expect(set("on", other)).rejects.toThrow("not of the client's own domain");
    expect(await row()).toEqual(before);

    expect(await set("on", "none")).toContain("read as the service account");
    expect(await stored()).not.toHaveProperty("search_console_reader");
  });

  it("refuses a property that belongs to another client", async () => {
    await run(["add", `a.${DOMAIN}`, "Below", "consulting"]);
    await expect(
      run(["search-performance", DOMAIN, "on", `sc-domain:${DOMAIN}`, "current"]),
    ).rejects.toThrow("belongs to another registered client");
  });
});

describe("the deployment contract's operations", () => {
  it("pass their arguments in the order the program reads them", () => {
    const contract = readFileSync(join(__dirname, "../../.l9/deployment.yaml"), "utf8");
    const program = "[node, dist/operations/client.js,";
    expect(contract).toContain(
      `${program} add, {parameter: domain}, {parameter: name}, {parameter: industry}]`,
    );
    expect(contract).toContain(
      `${program} target-keywords, {parameter: domain}, {parameter: priority}, {parameter: terms}, {parameter: confirm}]`,
    );
    expect(contract).toContain(
      `${program} search-performance, {parameter: domain}, {parameter: state}, {parameter: property}, {parameter: reader}]`,
    );
    expect(contract).toContain(
      `${program} advertising, {parameter: domain}, {parameter: state}, {parameter: tenant_ref}]`,
    );
  });

  it("are refused with a wrong command or a wrong number of arguments", async () => {
    for (const args of [[], ["add", "a.example"], ["remove", "a.example", "b", "c"]]) {
      await expect(run(args)).rejects.toThrow("usage:");
    }
  });
});
