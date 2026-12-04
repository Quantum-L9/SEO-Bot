/* L9_META
 * layer: test
 * role: live_integration_test
 * status: active
 */

/**
 * Gate 5: the Drizzle receipt store against real Postgres, on the migrated
 * schema (migration 0006). Appends receipts of every kind and proves that
 * deduplication sees only live, successful submissions, per client and per
 * engine.
 *
 * Cleanup deletes only the rows this test wrote, by its own seeded client id.
 * That is test teardown on a test tenant; product code has no delete path
 * (tests/modules/discoverability/receipt-store.test.ts).
 */

import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { SubmissionReceipt } from "../../src/services/submission-ledger.js";
import { DrizzleSubmissionReceiptStore } from "../../src/services/submission-receipt-store.js";
import { connect, dropClient, liveServicesUnavailable, seedClient } from "./services.js";

const skip = await liveServicesUnavailable();

const VERIFICATION = {
  contractVersion: "1.1.0",
  checkedAt: "2026-12-04T12:00:00.000Z",
  reportStatus: "pass" as const,
};

function receipt(
  clientId: string,
  overrides: Partial<SubmissionReceipt> & Pick<SubmissionReceipt, "createdAt">,
): SubmissionReceipt {
  return {
    clientId,
    engine: "indexnow",
    outcome: "submitted",
    dryRun: false,
    urls: [],
    responseStatus: 200,
    error: null,
    verification: VERIFICATION,
    ...overrides,
  };
}

describe.skipIf(skip)("search_submission_receipts — Drizzle store round trip", () => {
  let ctx: ReturnType<typeof connect>;
  let clientA: string;
  let clientB: string;

  beforeAll(async () => {
    ctx = connect();
    clientA = await seedClient(ctx.db, `receipts-a-${Date.now()}`);
    clientB = await seedClient(ctx.db, `receipts-b-${Date.now()}`);
  });

  afterAll(async () => {
    for (const id of [clientA, clientB]) {
      await ctx.db.execute(
        sql`DELETE FROM search_submission_receipts WHERE client_id = ${id}::uuid`,
      );
      await dropClient(ctx.db, id);
    }
    await ctx.pool.end();
  });

  it("appends receipts and reads back only live submitted signatures, latest wins", async () => {
    const store = new DrizzleSubmissionReceiptStore(ctx.db);
    const page = "https://www.site.example/";
    const about = "https://www.site.example/about/";
    await store.append(
      receipt(clientA, {
        createdAt: "2026-12-04T10:00:00.000Z",
        urls: [
          { url: page, signature: "sig-page-1" },
          { url: about, signature: "sig-about-1" },
        ],
      }),
    );
    // A later live submission of /about/ with new content supersedes the first.
    await store.append(
      receipt(clientA, {
        createdAt: "2026-12-04T11:00:00.000Z",
        urls: [{ url: about, signature: "sig-about-2" }],
      }),
    );
    // None of these may count as a past submission.
    await store.append(
      receipt(clientA, {
        createdAt: "2026-12-04T12:00:00.000Z",
        outcome: "dry_run",
        dryRun: true,
        responseStatus: null,
        urls: [{ url: page, signature: "sig-page-dry" }],
      }),
    );
    await store.append(
      receipt(clientA, {
        createdAt: "2026-12-04T12:30:00.000Z",
        outcome: "failed",
        responseStatus: 429,
        error: "HTTP 429",
        urls: [{ url: page, signature: "sig-page-failed" }],
      }),
    );
    await store.append(
      receipt(clientA, {
        createdAt: "2026-12-04T13:00:00.000Z",
        outcome: "skipped_unchanged",
        responseStatus: null,
      }),
    );

    const signatures = await store.lastSubmittedSignatures(clientA, "indexnow");
    expect(Object.fromEntries(signatures)).toEqual({
      [page]: "sig-page-1",
      [about]: "sig-about-2",
    });

    const stored = await ctx.db.execute(
      sql`SELECT count(*)::int AS n FROM search_submission_receipts WHERE client_id = ${clientA}::uuid`,
    );
    expect((stored as unknown as { rows: { n: number }[] }).rows[0]?.n).toBe(5);
  });

  it("scopes deduplication to one client and one engine", async () => {
    const store = new DrizzleSubmissionReceiptStore(ctx.db);
    expect((await store.lastSubmittedSignatures(clientA, "bing_webmaster")).size).toBe(0);
    expect((await store.lastSubmittedSignatures(clientB, "indexnow")).size).toBe(0);
  });

  it("the migration created the dedup index", async () => {
    const index = await ctx.db.execute(sql`
      SELECT indexdef FROM pg_indexes
      WHERE tablename = 'search_submission_receipts'
        AND indexname = 'idx_search_submission_receipts_client_engine_created'
    `);
    const rows = (index as unknown as { rows: { indexdef: string }[] }).rows;
    expect(rows).toHaveLength(1);
    expect(rows[0]?.indexdef).toContain("(client_id, engine, created_at)");
  });
});
