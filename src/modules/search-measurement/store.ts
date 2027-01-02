/* L9_META
 * layer: module
 * role: seo_bot_engine
 * status: active
 */

/** Drizzle stores for the search measurement tables (migration 0007). */

import { createHash } from "node:crypto";
import { and, desc, eq, gte, isNull, lt, lte, or, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import {
  referringDomainSnapshots,
  searchConsoleDaily,
  searchConsoleGrants,
} from "../../core/database/schema-extensions.js";
import { ALERT_EVERY_DAYS, type GrantStore, type SearchConsoleGrant } from "./google-grant.js";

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
      .select({ sealedRefreshToken: searchConsoleGrants.sealedRefreshToken })
      .from(searchConsoleGrants)
      .where(eq(searchConsoleGrants.clientId, clientId))
      .limit(1);
    return row ?? null;
  }

  async save(input: Parameters<GrantStore["save"]>[0]): Promise<boolean> {
    const grant = {
      sealedRefreshToken: input.sealedRefreshToken,
      grantedAt: input.at,
      workedAt: null,
      refusedAt: null,
      alertedAt: null,
    };
    const saved = await this.db
      .insert(searchConsoleGrants)
      .values({ clientId: input.clientId, ...grant })
      .onConflictDoUpdate({
        target: searchConsoleGrants.clientId,
        set: grant,
        setWhere: lt(searchConsoleGrants.grantedAt, input.linkIssuedAt),
      })
      .returning({ clientId: searchConsoleGrants.clientId });
    return saved.length > 0;
  }

  private readonly same = (clientId: string, grant: SearchConsoleGrant) =>
    and(
      eq(searchConsoleGrants.clientId, clientId),
      eq(searchConsoleGrants.sealedRefreshToken, grant.sealedRefreshToken),
    );

  async worked(clientId: string, grant: SearchConsoleGrant, at: Date): Promise<void> {
    await this.db
      .update(searchConsoleGrants)
      .set({ workedAt: at, refusedAt: null, alertedAt: null })
      .where(this.same(clientId, grant));
  }

  async refused(clientId: string, grant: SearchConsoleGrant, at: Date): Promise<boolean> {
    const due = new Date(at.getTime() - ALERT_EVERY_DAYS * 86_400_000);
    const { alertedAt, refusedAt } = searchConsoleGrants;
    const marked = await this.db
      .update(searchConsoleGrants)
      .set({ refusedAt: sql`coalesce(${refusedAt}, ${sql.param(at, refusedAt)})`, alertedAt: at })
      .where(and(this.same(clientId, grant), or(isNull(alertedAt), lte(alertedAt, due))))
      .returning({ clientId: searchConsoleGrants.clientId });
    return marked.length > 0;
  }
}
