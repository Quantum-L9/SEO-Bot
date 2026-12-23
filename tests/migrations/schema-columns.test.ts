/* L9_META
 * layer: test
 * role: migration_contract_test
 * status: active
 */

/**
 * Every column the Drizzle schema declares is created by a migration.
 *
 * Drizzle names all declared columns in an INSERT, so one column without a
 * migration fails every insert into its table on a database built from the
 * migrations. `action_outcomes` was in that state for three columns
 * (migration 0008). This reads the shipped SQL text, so it needs no database.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { is } from "drizzle-orm";
import { getTableConfig, PgTable } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";
import * as base from "../../src/core/database/schema.js";
import * as extensions from "../../src/core/database/schema-extensions.js";
import * as intelligence from "../../src/core/database/schema-intelligence.js";
import * as reporting from "../../src/core/database/schema-reporting.js";

const ROOT = process.cwd();
const DATABASE_DIR = join(ROOT, "src", "core", "database");

/**
 * Declared, created only by `src/core/schema-additions.sql` (ADR-0008, applied
 * by hand), and read or written by no code. The last test keeps this true: the
 * first use of one of these tables has to bring its migration.
 */
const NOT_MIGRATED = new Map([
  ["agent_jobs", "agentJobs"],
  ["budget_violations", "budgetViolations"],
  ["compensation_log", "compensationLog"],
]);

/** `table` → columns, from CREATE TABLE and ALTER TABLE ... ADD COLUMN statements. */
function migratedColumns(sql: string): Map<string, Set<string>> {
  const tables = new Map<string, Set<string>>();
  const code = sql.replace(/--.*$/gm, "");
  const add = (table: string, column: string) =>
    tables.set(table, (tables.get(table) ?? new Set()).add(column));
  const relation = String.raw`(?:"?(\w+)"?\.)?"?(\w+)"?`;
  const create = new RegExp(
    String.raw`CREATE TABLE (?:IF NOT EXISTS )?${relation}\s*\(([\s\S]*?)\n\s*\);`,
    "gi",
  );
  for (const [, , table = "", body = ""] of code.matchAll(create)) {
    for (const line of body.split("\n")) {
      const column = /^\s*"(\w+)"\s/.exec(line)?.[1];
      if (column) add(table, column);
    }
  }
  const alter = new RegExp(`ALTER TABLE (?:IF EXISTS )?(?:ONLY )?${relation}([^;]*);`, "gi");
  for (const [, , table = "", body = ""] of code.matchAll(alter)) {
    for (const match of body.matchAll(/ADD COLUMN (?:IF NOT EXISTS )?"?(\w+)"?/gi)) {
      add(table, match[1] as string);
    }
  }
  return tables;
}

const migrations = readdirSync(join(ROOT, "drizzle"))
  .filter((name) => name.endsWith(".sql"))
  .map((name) => readFileSync(join(ROOT, "drizzle", name), "utf8"))
  .join("\n");

const modules = { base, extensions, intelligence, reporting };
const declared = Object.values(modules)
  .flatMap((module) => Object.values(module) as unknown[])
  .filter((value): value is PgTable => is(value, PgTable))
  .map((table) => getTableConfig(table));

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return name.endsWith(".ts") ? [path] : [];
  });
}

describe("every declared column has a migration", () => {
  it("reads every schema module there is", () => {
    // A new schema*.ts file that is not imported above would go unchecked.
    expect(readdirSync(DATABASE_DIR).filter((name) => name.startsWith("schema"))).toHaveLength(
      Object.keys(modules).length,
    );
    expect(declared.length).toBeGreaterThan(20);
  });

  it("finds no declared column that no migration creates", () => {
    const created = migratedColumns(migrations);
    const missing = declared
      .filter((table) => !NOT_MIGRATED.has(table.name))
      .flatMap((table) =>
        table.columns
          .filter((column) => !created.get(table.name)?.has(column.name))
          .map((column) => `${table.name}.${column.name}`),
      );
    expect(missing, "declared in schema*.ts but created by no drizzle/*.sql").toEqual([]);
  });

  it("detects a column whose migration is missing", () => {
    // Guards the guard: without 0008 the check above must name its columns.
    const without = migrations.replace(/ALTER TABLE "action_outcomes" ADD COLUMN[^;]*;/g, "");
    const columns = migratedColumns(without).get("action_outcomes");
    expect(columns?.has("learnings")).toBe(true);
    for (const name of ["memory_record_id", "memory_promoted_at", "memory_promotion_error"]) {
      expect(columns?.has(name), name).toBe(false);
      expect(migratedColumns(migrations).get("action_outcomes")?.has(name), name).toBe(true);
    }
  });

  it("exempts only tables that no code uses", () => {
    const users = sourceFiles(join(ROOT, "src"))
      .filter((file) => !file.startsWith(DATABASE_DIR))
      .filter((file) => {
        const text = readFileSync(file, "utf8");
        return [...NOT_MIGRATED].some(([table, key]) =>
          new RegExp(`\\b(${table}|${key})\\b`).test(text),
        );
      });
    expect(users, "this table is used now: give it a migration and drop the exemption").toEqual([]);
  });
});
