/* L9_META
 * layer: test
 * role: service_unit_test
 * status: active
 */

/**
 * The weekly report counts outreach drafts as drafts, and renders a pending
 * approval whose options are stored as jsonb. The mail transport is a double.
 */

import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  queue: [] as unknown[][],
  wheres: [] as unknown[],
  sendMail: vi.fn(async (_mail: { html: string }) => undefined),
  logged: vi.fn(),
}));

vi.mock("nodemailer", () => ({
  default: { createTransport: () => ({ sendMail: state.sendMail }) },
}));
vi.mock("../../src/core/config.js", () => ({
  getConfig: () => ({ SMTP_PASSWORD: "pass", OPERATOR_CC_EMAIL: "operator@example.com" }),
}));
vi.mock("../../src/core/logger.js", () => ({
  createModuleLogger: () => ({
    info: state.logged,
    warn: state.logged,
    error: state.logged,
    debug: state.logged,
  }),
}));
vi.mock("../../src/core/database/index.js", async () => {
  const schema = {
    ...(await vi.importActual<object>("../../src/core/database/schema.js")),
    ...(await vi.importActual<object>("../../src/core/database/schema-extensions.js")),
  };
  return {
    getDb: () => ({
      select: () => {
        const p = Promise.resolve(state.queue.shift() ?? []) as Promise<unknown> &
          Record<string, (arg?: unknown) => unknown>;
        for (const m of ["from", "orderBy", "limit"]) p[m] = () => p;
        p.where = (condition?: unknown) => {
          state.wheres.push(condition);
          return p;
        };
        return p;
      },
    }),
    schema,
  };
});

import {
  collectWeeklyData,
  generateAndDeliverWeeklyReport,
} from "../../src/services/weekly-report.js";

const OPTION = { id: "a", label: "Rewrite the intro", recommended: true, confidence: 0.8 };

beforeEach(() => {
  state.sendMail.mockClear();
  state.logged.mockClear();
  state.wheres = [];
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

  it("writes no e-mail address to the log, delivered or refused", async () => {
    const config = { ownerEmail: "owner@acme.example" };
    const answers = state.queue.slice(1);
    for (const refused of [false, true]) {
      state.queue = [[{ name: "Acme", domain: "acme.example", config }], ...answers];
      if (refused) {
        const refusal = new Error("550 5.1.1 <owner@acme.example>: unknown user");
        state.sendMail.mockRejectedValueOnce(Object.assign(refusal, { responseCode: 550 }));
      }
      await generateAndDeliverWeeklyReport("c1");
    }
    expect(state.sendMail).toHaveBeenCalledTimes(2);
    expect(state.logged.mock.calls).toEqual(
      expect.arrayContaining([
        [expect.objectContaining({ recipient: "client", copied: true }), "Weekly report delivered"],
        [expect.objectContaining({ responseCode: 550 }), "Failed to deliver weekly report"],
      ]),
    );
    expect(JSON.stringify(state.logged.mock.calls)).not.toContain("@");
  });

  it("labels a change a release shipped as released, not as completed", async () => {
    const row = { description: "d", rationale: "r", triggeredBy: "t", riskLevel: "low" };
    state.queue[3] = [
      { ...row, action: "meta_title_update", status: "auto_executed" },
      { ...row, action: "faq_content_add", status: "approved" },
    ];
    await generateAndDeliverWeeklyReport("c1");
    const html = state.sendMail.mock.calls[0]?.[0].html ?? "";
    expect(html).toMatch(/meta_title_update[\s\S]*Completed[\s\S]*faq_content_add/);
    expect(html).toMatch(/faq_content_add[\s\S]*Released by Website-Bot/);
  });

  it("shows the site's vitals in their own units, and what was not measured", async () => {
    state.queue[2] = [
      {
        source: "psi",
        scope: "page",
        device: "mobile",
        url: "https://acme.example",
        lcp: 2600,
        inp: null,
        cls: 0,
        measuredAt: new Date(),
      },
    ];
    await generateAndDeliverWeeklyReport("c1");
    const html = state.sendMail.mock.calls[0]?.[0].html ?? "";
    expect(html).toMatch(/LCP[\s\S]*2\.6s[\s\S]*needs improvement/);
    expect(html).toMatch(/CLS[\s\S]*0\.000[\s\S]*good/);
    expect(html).toMatch(/INP[\s\S]*N\/A[\s\S]*not measured/);
    expect(html).toContain("one lab test of the home page (mobile)");
  });

  it("says so when nothing was measured", async () => {
    await generateAndDeliverWeeklyReport("c1");
    expect(state.sendMail.mock.calls[0]?.[0].html).toContain("Not measured in the last two weeks");
  });

  it("asks for approved rows only when they carry a release stamp", async () => {
    await collectWeeklyData("c1");
    const query = new PgDialect().sqlToQuery(state.wheres[3] as SQL);
    expect(query.sql).toContain(`-> 'release'`);
    expect(query.params).toEqual(expect.arrayContaining(["auto_executed", "approved"]));
  });

  it("renders the options of a pending approval stored as a jsonb array", async () => {
    await generateAndDeliverWeeklyReport("c1");
    expect(state.sendMail.mock.calls[0]?.[0].html).toContain("Rewrite the intro");
  });
});
