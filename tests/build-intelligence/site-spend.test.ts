/* L9_META
 * layer: test
 * role: service_unit_test
 * status: active
 */

/**
 * One site, one spending total: an AI call under the database id and a search-data call under
 * the canonical id draw on the same limits. Fake transport only; no paid call is made.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createDeepSeekChat,
  type DeepSeekChatCall,
} from "../../src/build-intelligence/deepseek-llm.js";
import { dataForSeoSpendGate } from "../../src/build-intelligence/provider-spend.js";
import { countedSpend } from "../../src/build-intelligence/spend-ledger.js";

const DATABASE_ID = "11111111-1111-4111-8111-111111111111";
const CANONICAL_ID = "acme-roofing";
const LIMITS = { monthlyUsd: 20, weeklyUsd: 7, globalMonthlyUsd: 31, dailyUsd: 1 };
const now = () => new Date("2026-12-27T12:00:00.000Z");

const lookup = vi.hoisted(() => ({ ids: async (id: string): Promise<string[]> => [id] }));
vi.mock("../../src/build-intelligence/site-spend-ids.js", () => ({
  siteSpendIds: (id: string) => lookup.ids(id),
}));

let dir = "";
let sent = 0;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "site-spend-"));
  sent = 0;
  lookup.ids = async (id) =>
    [DATABASE_ID, CANONICAL_ID].includes(id) ? [DATABASE_ID, CANONICAL_ID] : [id];
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const searchData = async (clientId: string, usd: number) =>
  dataForSeoSpendGate({ clientId, buildId: "b", dir, now, ceilings: LIMITS }).reserve(
    "/serp/google/organic/live/advanced",
    usd,
  );

const call: DeepSeekChatCall = {
  operation: "profile:serp-analysis",
  policyName: "profile:serp-analysis/thinking-disabled@1",
  model: "deepseek-flash",
  clientId: DATABASE_ID,
  module: "serp-intelligence",
  purpose: "unit",
  systemPrompt: "system",
  userPrompt: "user",
  maxOutputTokens: 100,
  thinking: "disabled",
  attempt: "initial",
};
const ai = (clientId = DATABASE_ID) =>
  createDeepSeekChat({
    env: { DEEPSEEK_API_KEY: "test-ds-key", DEEPSEEK_BASE_URL: "https://ds.invalid" },
    ledgerDir: dir,
    ceilings: LIMITS,
    now,
    transport: async () => {
      sent += 1;
      return Response.json({
        choices: [{ finish_reason: "stop", message: { content: "ok" } }],
        usage: { prompt_tokens: 50, completion_tokens: 10 },
      });
    },
  })({ ...call, clientId });

describe("one spending total per site", () => {
  it("refuses an AI call when the site's search data has used up the day", async () => {
    await searchData(CANONICAL_ID, 1);
    await expect(ai()).rejects.toThrow(/DAILY_SPEND_CAP/);
    expect(sent).toBe(0);
    // Another site's allowance is its own.
    await ai("22222222-2222-4222-8222-222222222222");
    expect(sent).toBe(1);
  });

  it("refuses search data that AI calls and search data together would take over the limit", async () => {
    await ai();
    await searchData(CANONICAL_ID, 0.6);
    await expect(searchData(CANONICAL_ID, 0.4)).rejects.toThrow(/DAILY_SPEND_CAP/);
    await searchData(CANONICAL_ID, 0.39);
  });

  it("holds the week and the month for the sum of both ids", async () => {
    const week = { ...LIMITS, dailyUsd: undefined };
    const spend = (clientId: string, usd: number, ceilings = week) =>
      dataForSeoSpendGate({ clientId, buildId: "b", dir, now, ceilings }).reserve("/x", usd);
    await spend(DATABASE_ID, 4);
    await expect(async () => spend(CANONICAL_ID, 4)).rejects.toThrow(/WEEKLY_CEILING/);
    await expect(async () =>
      spend(CANONICAL_ID, 4, { ...week, weeklyUsd: 100, monthlyUsd: 7 }),
    ).rejects.toThrow(/MONTHLY_BUDGET/);
  });

  it("refuses both kinds of call when the site's ids cannot be read", async () => {
    lookup.ids = async () => {
      throw new Error("connection refused");
    };
    await expect(searchData(CANONICAL_ID, 0.1)).rejects.toMatchObject({
      code: "SPEND_LEDGER_IO_ERROR",
    });
    await expect(ai()).rejects.toThrow(/ledger I\/O failed.*connection refused/);
    expect(sent).toBe(0);
  });
});

describe("what the dashboard shows of the ledger", () => {
  it("adds up every client's calls of the day and the month at what they count", async () => {
    const on = (day: string, clientId: string) =>
      dataForSeoSpendGate({
        clientId,
        buildId: "b",
        dir,
        now: () => new Date(`${day}T12:00:00.000Z`),
        ceilings: LIMITS,
      });
    const today = on("2026-12-27", "a");
    today.settle(await today.reserve("/x", 0.5), 0.2); // counts at what it cost
    await on("2026-12-27", "other").reserve("/x", 0.3);
    await on("2026-12-26", "a").reserve("/x", 0.1);
    await on("2026-11-30", "a").reserve("/x", 0.7);
    const { dayUsd, monthUsd } = countedSpend(dir, now());
    expect(dayUsd).toBeCloseTo(0.5, 9);
    expect(monthUsd).toBeCloseTo(0.6, 9);
  });

  it("is zero before the first paid call, and throws when the file is damaged", () => {
    expect(countedSpend(dir, now())).toEqual({ dayUsd: 0, monthUsd: 0 });
    writeFileSync(path.join(dir, "spend-ledger.json"), "{");
    expect(() => countedSpend(dir, now())).toThrow(/unreadable/);
  });
});
