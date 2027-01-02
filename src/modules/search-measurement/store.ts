/* L9_META
 * layer: module
 * role: seo_bot_engine
 * status: active
 */

/** Drizzle stores for the search measurement tables (migration 0007). */

import { createHash } from "node:crypto";
import { and, desc, eq, gte, isNull, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import {
  referringDomainSnapshots,
  searchConsoleDaily,
  searchConsoleGrants,
} from "../../core/database/schema-extensions.js";
import type { GrantStore, SearchConsoleGrant } from "./google-grant.js";

// biome-ignore lint/suspicious/noExplicitAny: any drizzle node-postgres instance, with or without a bound schema
type Db = NodePgDatabase<any>;

export interface PerformanceRow {
  /** The page URL, the query, or the day, by the dimension asked for. */
  key: string;
  clicks: number;
  impressions: number;
  /** 0–1. */
  ctr: number;
  position: number;
}

export interface SearchConsoleDay {
  clientId: string;
  property: string;
  date: string;
  total: PerformanceRow;
  pages: PerformanceRow[];
  queries: PerformanceRow[];
  fetchedAt: Date;
}

export interface SearchConsoleStore {
  /** Days from `since` on whose total row is stored, i.e. fully stored days. */
  completeDays(clientId: string, property: string, since: string): Promise<Set<string>>;
  saveDay(day: SearchConsoleDay): Promise<void>;
}

/** 11 columns a row: well under Postgres' 65,535 bind parameters. */
const INSERT_CHUNK = 1000;

const keyHash = (key: string) => createHash("sha256").update(key).digest("hex");

export class DrizzleSearchConsoleStore implements SearchConsoleStore {
  constructor(private readonly db: Db) {}

  async completeDays(clientId: string, property: string, since: string): Promise<Set<string>> {
    const rows = await this.db
      .select({ date: searchConsoleDaily.date })
      .from(searchConsoleDaily)
      .where(
        and(
          eq(searchConsoleDaily.clientId, clientId),
          eq(searchConsoleDaily.property, property),
          eq(searchConsoleDaily.dimension, "total"),
          gte(searchConsoleDaily.date, since),
        ),
      );
    return new Set(rows.map((row) => row.date));
  }

  /** One transaction, total row last: a crash leaves the day unstored, never half stored. */
  async saveDay(day: SearchConsoleDay): Promise<void> {
    const { clientId, property, date, fetchedAt } = day;
    const values = (dimension: "page" | "query" | "total", rows: PerformanceRow[]) =>
      // The last row per key wins: one INSERT may not touch a conflict target twice.
      [...new Map(rows.map((row) => [row.key, row])).values()].map((row) => ({
        ...row,
        clientId,
        property,
        date,
        dimension,
        keyHash: keyHash(row.key),
        fetchedAt,
      }));
    const all = [
      ...values("page", day.pages),
      ...values("query", day.queries),
      ...values("total", [{ ...day.total, key: "" }]),
    ];
    await this.db.transaction(async (tx) => {
      for (let i = 0; i < all.length; i += INSERT_CHUNK) {
        await tx
          .insert(searchConsoleDaily)
          .values(all.slice(i, i + INSERT_CHUNK))
          .onConflictDoUpdate({
            target: [
              searchConsoleDaily.clientId,
              searchConsoleDaily.property,
              searchConsoleDaily.date,
              searchConsoleDaily.dimension,
              searchConsoleDaily.keyHash,
            ],
            set: {
              clicks: sql`excluded.clicks`,
              impressions: sql`excluded.impressions`,
              ctr: sql`excluded.ctr`,
              position: sql`excluded.position`,
              fetchedAt: sql`excluded.fetched_at`,
            },
          });
      }
    });
  }
}

export interface ReferringDomainSnapshot {
  clientId: string;
  target: string;
  snapshotDate: string;
  referringDomains: number;
  backlinks: number | null;
  domainRank: number | null;
  observedAt: Date;
}

export interface ReferringDomainStore {
  latestSnapshotDate(clientId: string, target: string): Promise<string | null>;
  save(snapshot: ReferringDomainSnapshot): Promise<void>;
}

export class DrizzleReferringDomainStore implements ReferringDomainStore {
  constructor(private readonly db: Db) {}

  async latestSnapshotDate(clientId: string, target: string): Promise<string | null> {
    const [row] = await this.db
      .select({ date: referringDomainSnapshots.snapshotDate })
      .from(referringDomainSnapshots)
      .where(
        and(
          eq(referringDomainSnapshots.clientId, clientId),
          eq(referringDomainSnapshots.target, target),
        ),
      )
      .orderBy(desc(referringDomainSnapshots.snapshotDate))
      .limit(1);
    return row?.date ?? null;
  }

  async save(snapshot: ReferringDomainSnapshot): Promise<void> {
    await this.db.insert(referringDomainSnapshots).values(snapshot).onConflictDoNothing();
  }
}

export class DrizzleGrantStore implements GrantStore {
  constructor(private readonly db: Db) {}

  async find(clientId: string): Promise<SearchConsoleGrant | null> {
    const [row] = await this.db
      .select({
        sealedRefreshToken: searchConsoleGrants.sealedRefreshToken,
        refusedAt: searchConsoleGrants.refusedAt,
      })
      .from(searchConsoleGrants)
      .where(eq(searchConsoleGrants.clientId, clientId))
      .limit(1);
    return row ?? null;
  }

  async save(clientId: string, sealedRefreshToken: string, at: Date): Promise<void> {
    const grant = { sealedRefreshToken, grantedAt: at, renewedAt: null, refusedAt: null };
    await this.db
      .insert(searchConsoleGrants)
      .values({ clientId, ...grant })
      .onConflictDoUpdate({ target: searchConsoleGrants.clientId, set: grant });
  }

  async renewed(clientId: string, at: Date): Promise<void> {
    await this.db
      .update(searchConsoleGrants)
      .set({ renewedAt: at, refusedAt: null })
      .where(eq(searchConsoleGrants.clientId, clientId));
  }

  async refused(clientId: string, at: Date): Promise<boolean> {
    const first = await this.db
      .update(searchConsoleGrants)
      .set({ refusedAt: at })
      .where(and(eq(searchConsoleGrants.clientId, clientId), isNull(searchConsoleGrants.refusedAt)))
      .returning({ clientId: searchConsoleGrants.clientId });
    return first.length > 0;
  }
}
