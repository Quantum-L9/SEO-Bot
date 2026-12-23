/* L9_META
 * layer: test
 * role: module_unit_test
 * status: active
 */

/**
 * Referring-domain snapshots through the real DataForSeoClient and the real
 * spend ledger (in a temporary directory); only the HTTP call is a double.
 */

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const http = vi.hoisted(() => ({ post: vi.fn() }));
const budget = vi.hoisted(() => ({ weekly: 5 }));
vi.mock("axios", () => ({ default: { post: http.post, isAxiosError: () => false } }));
vi.mock("../../../src/core/logger.js", () => ({
  createModuleLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock("../../../src/core/config.js", () => ({
  getConfig: () => ({
    DATAFORSEO_LOGIN: "fixture login",
    DATAFORSEO_PASSWORD: "fixture password",
    DATAFORSEO_TIMEOUT_MS: 1000,
    DEFAULT_CLIENT_MONTHLY_BUDGET: 20,
    DEFAULT_CLIENT_WEEKLY_CEILING: budget.weekly,
    GLOBAL_MONTHLY_HARD_CEILING: 100,
    DAILY_SPEND_CAP: 0,
  }),
}));

import { snapshotClientReferringDomains } from "../../../src/modules/search-measurement/index.js";
import {
  type BacklinkSource,
  snapshotReferringDomains,
} from "../../../src/modules/search-measurement/referring-domains.js";
import type {
  ReferringDomainSnapshot,
  ReferringDomainStore,
} from "../../../src/modules/search-measurement/store.js";

import {
  DataForSeoTaskError,
  DataForSeoUnavailableError,
} from "../../../src/services/dataforseo.js";

class MemoryStore implements ReferringDomainStore {
  rows: ReferringDomainSnapshot[] = [];
  async latestSnapshotDate(clientId: string, target: string) {
    const dates = this.rows
      .filter((r) => r.clientId === clientId && r.target === target)
      .map((r) => r.snapshotDate)
      .sort();
    return dates[dates.length - 1] ?? null;
  }
  async save(row: ReferringDomainSnapshot) {
    this.rows.push(row);
  }
}

const summary = (result: object | null) => ({
  data: {
    status_code: 20000,
    cost: 0.024036,
    tasks: [{ status_code: result ? 20000 : 40400, result: result ? [result] : null }],
  },
});

let dir: string;
let store: MemoryStore;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "referring-domains-"));
  store = new MemoryStore();
  budget.weekly = 5;
  http.post.mockReset();
  http.post.mockResolvedValue(summary({ backlinks: 90, referring_domains: 12, rank: 40 }));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const run = (at: string, capabilities: object = { referring_domains: true }, clientId = "c-1") =>
  snapshotClientReferringDomains(
    {
      data: {
        clientId,
        clientDomain: "www.site.example",
        clientConfig: { canonicalClientId: "site_example", discoverability: { capabilities } },
      },
    },
    { store, spendDir: dir, now: () => new Date(at) },
  );
const ledger = () => JSON.parse(readFileSync(join(dir, "spend-ledger.json"), "utf8"));

describe("links:snapshot-referring-domains", () => {
  it("stores the provider's count and settles the reported cost on the client's build budget", async () => {
    await run("2026-12-20T12:00:00Z");
    expect(http.post.mock.calls[0]?.[0]).toBe(
      "https://api.dataforseo.com/v3/backlinks/summary/live",
    );
    expect(http.post.mock.calls[0]?.[1]).toMatchObject([{ target: "site.example" }]);
    expect(store.rows).toEqual([
      expect.objectContaining({
        clientId: "c-1",
        target: "site.example",
        snapshotDate: "2026-12-20",
        referringDomains: 12,
      }),
    ]);
    expect(ledger().entries).toEqual([
      expect.objectContaining({
        clientId: "site_example",
        buildId: "scheduled:links:snapshot-referring-domains:2026-W51",
        provider: "dataforseo",
      }),
    ]);
    // Whatever the client's price table says, the reservation covers the bill.
    expect(ledger().entries[0].usd).toBeGreaterThanOrEqual(0.024036);
    expect(ledger().settlements).toEqual([expect.objectContaining({ usd: 0.024036 })]);
  });

  it("records an unreported backlink count as null, never as 0", async () => {
    http.post.mockResolvedValue(summary({ referring_domains: 12, rank: 40 }));
    await run("2026-12-20T12:00:00Z");
    expect(store.rows[0]).toMatchObject({ referringDomains: 12, backlinks: null });
  });

  it("pays once a week however often the job is retried, and again the next week", async () => {
    await run("2026-12-20T12:00:00Z");
    await run("2026-12-20T12:05:00Z");
    await run("2026-12-23T12:00:00Z");
    expect(http.post).toHaveBeenCalledTimes(1);
    await run("2026-12-27T11:59:00Z");
    expect(http.post).toHaveBeenCalledTimes(2);
    expect(store.rows.map((r) => r.snapshotDate)).toEqual(["2026-12-20", "2026-12-27"]);
  });

  it("sends nothing and stores nothing when the client's budget cannot cover the call", async () => {
    budget.weekly = 0.02;
    await expect(run("2026-12-20T12:00:00Z")).rejects.toThrow(
      /DEFAULT_CLIENT_WEEKLY_CEILING; not dispatched/,
    );
    expect(http.post).not.toHaveBeenCalled();
    expect(store.rows).toEqual([]);
  });

  it.each([[{}], [{ referring_domains: "yes" }], [{ search_performance: true }]])(
    "spends nothing for a client whose capability is off (%j)",
    async (capabilities) => {
      await run("2026-12-20T12:00:00Z", capabilities);
      expect(http.post).not.toHaveBeenCalled();
    },
  );

  it("stores nothing when the provider's task failed or its reply holds no profile", async () => {
    http.post.mockResolvedValue(summary(null));
    await run("2026-12-20T12:00:00Z");
    http.post.mockResolvedValue({
      data: { status_code: 20000, tasks: [{ status_code: 20000, result: [] }] },
    });
    await run("2026-12-20T12:00:00Z");
    expect(http.post).toHaveBeenCalledTimes(2);
    expect(store.rows).toEqual([]);
  });

  describe("what a source reports", () => {
    const zero = { totalBacklinks: 0, referringDomains: 0, domainRating: 0 };
    const snapshot = (getBacklinkProfile: BacklinkSource["getBacklinkProfile"]) =>
      snapshotReferringDomains({
        clientId: "c-1",
        target: "site.example",
        source: { getBacklinkProfile },
        store,
        now: new Date("2026-12-20T12:00:00Z"),
      });

    it("is a real zero only when the source says it observed the number", async () => {
      expect(await snapshot(async () => zero)).toBe("no_profile_returned");
      expect(await snapshot(async () => ({ ...zero, observed: false }))).toBe(
        "no_profile_returned",
      );
      expect(store.rows).toEqual([]);
      expect(await snapshot(async () => ({ ...zero, observed: true }))).toBe("stored");
      expect(store.rows).toEqual([
        expect.objectContaining({ referringDomains: 0, backlinks: 0, domainRank: null }),
      ]);
    });

    it("is no snapshot when the task failed, and a failed job for anything else", async () => {
      const failing = (error: Error) => snapshot(() => Promise.reject(error));
      expect(await failing(new DataForSeoTaskError("task failed", 40400))).toBe("task_failed");
      await expect(failing(new DataForSeoUnavailableError("unreachable"))).rejects.toThrow(
        "unreachable",
      );
      expect(store.rows).toEqual([]);
    });
  });
});
