/* L9_META
 * layer: service
 * role: seo_bot_engine
 * status: active
 */

/**
 * Durable, append-only store for search submission receipts (campaign 10,
 * ADR-0020), on Drizzle over `search_submission_receipts` (migration 0006).
 *
 * This module only INSERTs and SELECTs. It has no update or delete path, and
 * `tests/modules/discoverability/receipt-store.test.ts` fails if one is added:
 * receipts are an audit log, and an audit log is append-only.
 */

import { and, asc, eq } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { getDb } from "../core/database/index.js";
import { searchSubmissionReceipts } from "../core/database/schema-extensions.js";
import { createModuleLogger } from "../core/logger.js";
import type { SubmissionMechanism } from "./search-submission.js";
import type { SignedUrl, SubmissionReceipt, SubmissionReceiptStore } from "./submission-ledger.js";

// biome-ignore lint/suspicious/noExplicitAny: any drizzle node-postgres instance, with or without a bound schema
type Db = NodePgDatabase<any>;

function signedUrls(value: unknown): SignedUrl[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (entry): entry is SignedUrl =>
      typeof entry === "object" &&
      entry !== null &&
      typeof (entry as SignedUrl).url === "string" &&
      typeof (entry as SignedUrl).signature === "string",
  );
}

export class DrizzleSubmissionReceiptStore implements SubmissionReceiptStore {
  constructor(private readonly db: Db) {}

  async append(receipt: SubmissionReceipt): Promise<void> {
    await this.db.insert(searchSubmissionReceipts).values({
      clientId: receipt.clientId,
      engine: receipt.engine,
      outcome: receipt.outcome,
      dryRun: receipt.dryRun,
      urls: receipt.urls,
      responseStatus: receipt.responseStatus,
      error: receipt.error,
      verification: receipt.verification,
      createdAt: new Date(receipt.createdAt),
    });
  }

  /** Latest signature per URL among live `submitted` receipts, oldest first so later rows win. */
  async lastSubmittedSignatures(
    clientId: string,
    engine: SubmissionMechanism,
  ): Promise<Map<string, string>> {
    const rows = await this.db
      .select({ urls: searchSubmissionReceipts.urls })
      .from(searchSubmissionReceipts)
      .where(
        and(
          eq(searchSubmissionReceipts.clientId, clientId),
          eq(searchSubmissionReceipts.engine, engine),
          eq(searchSubmissionReceipts.outcome, "submitted"),
          eq(searchSubmissionReceipts.dryRun, false),
        ),
      )
      .orderBy(asc(searchSubmissionReceipts.createdAt));
    const latest = new Map<string, string>();
    for (const row of rows) {
      for (const { url, signature } of signedUrls(row.urls)) latest.set(url, signature);
    }
    return latest;
  }
}

const logger = createModuleLogger("submission-receipts");

/**
 * The production store, on the bot's database pool. Returns null when the
 * database is not available, and the caller then refuses to submit: a
 * submission without a durable receipt is not allowed.
 */
export function productionSubmissionReceiptStore(): SubmissionReceiptStore | null {
  try {
    return new DrizzleSubmissionReceiptStore(getDb());
  } catch (error) {
    logger.error(
      { error: error instanceof Error ? error.message : String(error) },
      "Submission receipt store unavailable",
    );
    return null;
  }
}
