/* L9_META
 * layer: test
 * role: module_unit_test
 * status: active
 */

/**
 * Search submission receipts are an append-only audit log (L9 law). These
 * static gates read the shipped source and migration: nothing may update or
 * delete a receipt, and the migration may only create the table, its foreign
 * key and its index. The live round-trip against real Postgres is
 * tests/live/submission-receipts.live.test.ts.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = process.cwd();

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return name.endsWith(".ts") ? [path] : [];
  });
}

const UPDATE_OR_DELETE = /\.(update|delete)\s*\(|\b(UPDATE|DELETE\s+FROM|TRUNCATE)\b/;

describe("search_submission_receipts is append-only", () => {
  it("the Drizzle store only inserts and selects", () => {
    const store = readFileSync(join(ROOT, "src/services/submission-receipt-store.ts"), "utf8");
    const code = store.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    expect(code).toMatch(/\.insert\(searchSubmissionReceipts\)/);
    expect(code).toMatch(/\.from\(searchSubmissionReceipts\)/);
    expect(code).not.toMatch(UPDATE_OR_DELETE);
  });

  it("no source file issues an update or delete against the table", () => {
    const offenders = sourceFiles(join(ROOT, "src")).filter((file) => {
      const text = readFileSync(file, "utf8");
      if (!/searchSubmissionReceipts|search_submission_receipts/.test(text)) return false;
      return text
        .split("\n")
        .some(
          (line) =>
            /searchSubmissionReceipts|search_submission_receipts/.test(line) &&
            UPDATE_OR_DELETE.test(line),
        );
    });
    expect(offenders).toEqual([]);
  });

  it("the migration creates the table, its foreign key and the dedup index, and nothing else", () => {
    const sql = readFileSync(join(ROOT, "drizzle/0006_search_submission_receipts.sql"), "utf8")
      .split("\n")
      .filter((line) => !line.startsWith("--"))
      .join("\n");
    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS "search_submission_receipts"/);
    expect(sql).toMatch(/FOREIGN KEY \("client_id"\) REFERENCES "public"\."clients"\("id"\)/);
    expect(sql).toMatch(
      /CREATE INDEX IF NOT EXISTS "idx_search_submission_receipts_client_engine_created" ON "search_submission_receipts" USING btree \("client_id","engine","created_at"\)/,
    );
    expect(sql).not.toMatch(
      /\b(DROP|TRUNCATE|UPDATE\s+"|DELETE\s+FROM|ALTER\s+TABLE\s+"(?!search_submission_receipts))/,
    );
    for (const column of [
      "client_id",
      "engine",
      "outcome",
      "dry_run",
      "urls",
      "response_status",
      "error",
      "verification",
      "created_at",
    ]) {
      expect(sql, `column ${column}`).toContain(`"${column}"`);
    }
  });
});
