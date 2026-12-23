/* L9_META
 * layer: test
 * role: service_unit_test
 * status: active
 */

/**
 * The weekly report counts outreach drafts as drafts, and renders a pending
 * approval whose options are stored as jsonb. The mail transport is a double.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  queue: [] as unknown[][],
  sendMail: vi.fn(async (_mail: { html: string }) => undefined),
}));

vi.mock("nodemailer", () => ({
  default: { createTransport: () => ({ sendMail: state.sendMail }) },
}));
vi.mock("../../src/core/config.js", () => ({
  getConfig: () => ({ SMTP_PASSWORD: "pass", OPERATOR_CC_EMAIL: "operator@example.com" }),
}));
vi.mock("../../src/core/logger.js", () => ({
  createModuleLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock("../../src/core/database/index.js", () => {
  const table = new Proxy({}, { get: () => ({}) });
  return {
    getDb: () => ({
      select: () => {
        const p = Promise.resolve(state.queue.shift() ?? []) as Promise<unknown> &
          Record<string, () => unknown>;
        for (const m of ["from", "where", "orderBy", "limit"]) p[m] = () => p;
        return p;
      },
    }),
    schema: new Proxy({}, { get: () => table }),
  };
});

import {
  collectWeeklyData,
  generateAndDeliverWeeklyReport,
} from "../../src/services/weekly-report.js";

const OPTION = { id: "a", label: "Rewrite the intro", recommended: true, confidence: 0.8 };

beforeEach(() => {
  state.sendMail.mockClear();
  // Query order: client, rankings, vitals, actions, pending, prospects.
  state.queue = [
    [{ name: "Acme", domain: "acme.example", config: {} }],
    [],
    [],
    [],
    [{ id: "p1", action: "content_rewrite", description: "d", options: [OPTION] }],
    [{ status: "outreach_queued" }, { status: "outreach_queued" }, { status: "ready" }],
  ];
});

describe("weekly report", () => {
  it("counts stored drafts as drafted and carries no sent count", async () => {
    const data = await collectWeeklyData("c1");
    expect(data?.linkBuilding.outreachDrafted).toBe(2);
    expect(data?.linkBuilding).not.toHaveProperty("outreachSent");
  });

  it("says drafted, not sent, in the delivered report", async () => {
    await generateAndDeliverWeeklyReport("c1");
    const html = state.sendMail.mock.calls[0]?.[0].html ?? "";
    expect(html).toContain("Outreach drafted (not sent): <strong>2</strong>");
    expect(html).not.toContain("Outreach sent");
  });

  it("renders the options of a pending approval stored as a jsonb array", async () => {
    await generateAndDeliverWeeklyReport("c1");
    expect(state.sendMail.mock.calls[0]?.[0].html).toContain("Rewrite the intro");
  });
});
