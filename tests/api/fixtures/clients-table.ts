/* L9_META
 * layer: test
 * role: api_test_fixture
 * status: active
 */

/**
 * An in-memory `clients` table for the registration tests that need state
 * across requests. It understands only the three statements the registration
 * route issues, by their rendered SQL, and throws on any other, so a changed
 * statement fails here instead of being imitated wrongly. The same statements
 * run against real Postgres in tests/live/registration.live.test.ts.
 */

import { isDeepStrictEqual } from "node:util";
import { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";

export interface ClientRow {
  id: string;
  domain: string;
  name: string;
  active: boolean;
  config: Record<string, unknown>;
}

type Json = Record<string, unknown>;

/** What a value looks like after a round trip through a jsonb column. */
const stored = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

function render(value: unknown): { sql: string; params: unknown[] } {
  if (!(value instanceof SQL)) throw new Error("expected a SQL expression");
  return new PgDialect().sqlToQuery(value);
}

const SAME_DECISION =
  `"clients"."config" -> 'website_factory_handoff' is not distinct from $1::jsonb` +
  ` and "clients"."config" -> 'last_production_release' is not distinct from $2::jsonb`;

/** Every plain string bound into a SQL expression, nested expressions included. */
function boundStrings(chunk: unknown): string[] {
  if (typeof chunk === "string") return [chunk];
  return chunk instanceof SQL ? chunk.queryChunks.flatMap(boundStrings) : [];
}

/** `config` after the settle statement: its queued jobs are off the pending list. */
export function settled<T extends Json>(config: T, set: { config: unknown }): T {
  const bound = boundStrings(set.config).find((value) => value.startsWith("["));
  if (bound === undefined) throw new Error("the settle statement binds no job list");
  const done = JSON.parse(bound) as unknown[];
  const record = config.monitoring_enrollment as { pending: unknown[] } | undefined;
  if (!Array.isArray(record?.pending)) return config;
  const pending = record.pending.filter((item) => !done.some((d) => isDeepStrictEqual(d, item)));
  return { ...config, monitoring_enrollment: { ...record, pending } };
}

export class ClientsTable {
  row: ClientRow | undefined;
  /** Every statement that changed the table, in order. */
  readonly writes: Array<"insert" | "update" | "settle"> = [];

  /** The `getDb()` double over this table. */
  readonly db = {
    select: () => ({
      from: () => ({ where: () => ({ limit: async () => (this.row ? [stored(this.row)] : []) }) }),
    }),
    insert: () => ({
      values: (values: Omit<ClientRow, "id">) => ({
        onConflictDoUpdate: (conflict: { set: Json; setWhere: unknown }) => ({
          returning: async () => this.upsert(values, conflict),
        }),
      }),
    }),
    update: () => ({
      set: (set: { config: unknown }) => ({
        where: async () => {
          if (!this.row) return;
          this.row.config = settled(this.row.config, set);
          this.writes.push("settle");
        },
      }),
    }),
  };

  private upsert(values: Omit<ClientRow, "id">, conflict: { set: Json; setWhere: unknown }) {
    if (!this.row) {
      this.row = { id: "client-row-1", ...stored(values) };
      this.writes.push("insert");
      return [stored(this.row)];
    }
    const where = render(conflict.setWhere);
    if (where.sql !== SAME_DECISION) throw new Error(`unknown upsert condition: ${where.sql}`);
    const { website_factory_handoff, last_production_release } = this.row.config;
    const expected = where.params.map((value) =>
      value === null ? undefined : JSON.parse(String(value)),
    );
    if (!isDeepStrictEqual([website_factory_handoff, last_production_release], expected)) return [];

    const { config: configSet, ...columns } = conflict.set;
    const merge = render(configSet);
    let incoming: Json;
    if (merge.sql === `"clients"."config" || excluded.config`) incoming = values.config;
    else if (merge.sql === `"clients"."config" || $1::jsonb`) {
      incoming = JSON.parse(String(merge.params[0])) as Json;
    } else throw new Error(`unknown config merge: ${merge.sql}`);
    this.row = {
      ...this.row,
      ...(columns as Partial<ClientRow>),
      config: { ...this.row.config, ...stored(incoming) },
    };
    this.writes.push("update");
    return [stored(this.row)];
  }
}
