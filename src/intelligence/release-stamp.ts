/* L9_META
 * layer: module
 * role: seo_bot_engine
 * status: active
 */

/**
 * ═══════════════════════════════════════════════════════════════════════════════
 * L9 SEO Bot - Release Stamp (ADR-0016, ADR-0021)
 *
 * The record that a proposed site change really shipped:
 *
 *   action_log.metadata.release = {
 *     contractId: string,   // the Website-Bot release contract, non-empty
 *     releasedAt: string,   // when it went live, ISO 8601 with a zone
 *   }
 *
 * It is written when Website-Bot registers a release that names the proposal,
 * and it is the only thing that lets a site change be measured. It is JSON on a
 * row other code also writes, so it is validated on every read: a stamp that
 * does not parse is no stamp, and the proposal stays unmeasured. A writer must
 * MERGE the key (`metadata || '{"release": …}'::jsonb`) and leave `status` and
 * `executed_at` alone. The writer is `src/api/clients/improvement-stamps.ts`; the
 * only code that takes a stamp back is `release-withdrawal.ts`.
 *
 * The same check exists twice on purpose. `confirmedRelease` is the authority.
 * `releaseConfirmedSql` states it in SQL so that a sweep with a LIMIT never
 * spends its slots on rows that are not ready. Both use one pattern, so they
 * agree. INTEL-06 in `scripts/intelligence/verify-invariants.ts` repeats the SQL.
 * ═══════════════════════════════════════════════════════════════════════════════
 */

import { type AnyColumn, type SQL, sql } from "drizzle-orm";
import { OFF_SITE_ACTIONS } from "./action-effects.js";

export interface ReleaseStamp {
  /** Id of the Website-Bot release contract that shipped the change. */
  readonly contractId: string;
  /** Instant the release went live: ISO 8601, `Z` or a numeric offset. */
  readonly releasedAt: string;
}

/**
 * `action_log.metadata.release_label`, written with the stamp when it says less
 * than "the page changed":
 *
 *  - `no_baseline`: no earlier production release is known to compare with.
 *  - `last_release_not_earlier`: the last recorded production release did not go
 *    live before this one, so it is no baseline for it.
 *  - `operator_declared`: page content cannot show the change, so only the
 *    operator's word says it shipped.
 *  - `page_not_in_release`: neither this release nor the one before is known to
 *    have the page the proposal names.
 */
export type ReleaseLabel =
  | "no_baseline"
  | "last_release_not_earlier"
  | "operator_declared"
  | "page_not_in_release";

/**
 * Whether the release lacks the page the proposal names (`release_page_absent`,
 * written with the stamp). Such a page has no visitors to measure after it.
 */
export function pageAbsentFromRelease(metadata: unknown): boolean {
  return (
    (metadata as { release_page_absent?: unknown } | null | undefined)?.release_page_absent === true
  );
}

/** One entry of `action_log.metadata.release_withdrawals`, oldest first. */
export interface ReleaseWithdrawal {
  readonly contractId: string | null;
  readonly releasedAt: string | null;
  readonly label: string | null;
  /** The measurement that was closed with it, if one was open. */
  readonly experimentId: string | null;
  readonly by: string;
  /** ISO instant, UTC. */
  readonly at: string;
}

/**
 * Contract ids of releases the operator reported as withdrawn. A repeat of such a
 * release's handoff must not stamp the proposal again.
 */
export function withdrawnReleases(metadata: unknown): string[] {
  const history = (metadata as { release_withdrawals?: unknown } | null | undefined)
    ?.release_withdrawals;
  if (!Array.isArray(history)) return [];
  return history.flatMap((entry) => {
    const id = (entry as { contractId?: unknown } | null)?.contractId;
    return typeof id === "string" ? [id] : [];
  });
}

/**
 * A real calendar instant in this century, with a zone. Written without
 * lookarounds or non-capturing groups so JavaScript and Postgres read it alike,
 * and strict about day-of-month so the `::timestamptz` cast below cannot raise.
 */
export const RELEASED_AT_PATTERN =
  "^(20([02468][048]|[13579][26])-02-29" +
  "|20[0-9][0-9]-(" +
  "(0[13578]|1[02])-(0[1-9]|[12][0-9]|3[01])" +
  "|(0[469]|11)-(0[1-9]|[12][0-9]|30)" +
  "|02-(0[1-9]|1[0-9]|2[0-8])" +
  "))T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]([.][0-9]{1,9})?" +
  "(Z|[+-](0[0-9]|1[0-4]):[0-5][0-9])$";

const RELEASED_AT = new RegExp(RELEASED_AT_PATTERN);

/**
 * The release stamp on an `action_log.metadata` value, or null when absent or
 * malformed. Shape only: use `confirmedRelease` to decide whether it counts.
 */
export function readReleaseStamp(metadata: unknown): ReleaseStamp | null {
  const release = (metadata as { release?: unknown } | null | undefined)?.release;
  if (typeof release !== "object" || release === null) return null;

  const { contractId, releasedAt } = release as Record<string, unknown>;
  if (typeof contractId !== "string" || !/[^ ]/.test(contractId)) return null;
  if (typeof releasedAt !== "string" || !RELEASED_AT.test(releasedAt)) return null;
  return { contractId, releasedAt };
}

/**
 * The release that shipped a proposal, or null when none has yet.
 *
 * Bounded on both sides. A release dated in the future has not happened, and one
 * dated before the proposal was recorded cannot contain it.
 */
export function confirmedRelease(
  row: { metadata: unknown; createdAt: Date },
  now: Date,
): ReleaseStamp | null {
  const release = readReleaseStamp(row.metadata);
  if (!release) return null;
  const releasedAt = new Date(release.releasedAt);
  return releasedAt >= row.createdAt && releasedAt <= now ? release : null;
}

/**
 * SQL: `confirmedRelease` is not null.
 *
 * The CASE is load-bearing: Postgres may evaluate AND operands in any order, and
 * casting a malformed string would fail the whole statement. `created_at` holds
 * UTC without a zone, and is cut to the milliseconds a JavaScript Date keeps.
 */
export function releaseConfirmedSql(
  row: { metadata: AnyColumn; createdAt: AnyColumn },
  now: Date,
): SQL {
  const { metadata, createdAt } = row;
  const releasedAt = sql`${metadata} #>> '{release,releasedAt}'`;
  return sql`(CASE
    WHEN jsonb_typeof(${metadata} #> '{release,contractId}') = 'string'
      AND btrim(${metadata} #>> '{release,contractId}') <> ''
      AND jsonb_typeof(${metadata} #> '{release,releasedAt}') = 'string'
      AND ${releasedAt} ~ ${RELEASED_AT_PATTERN}
    THEN (${releasedAt})::timestamptz
      BETWEEN (date_trunc('milliseconds', ${createdAt}) AT TIME ZONE 'UTC')
      AND ${now.toISOString()}::timestamptz
    ELSE false
  END)`;
}

/** SQL: the record was logged as proposal-only. Mirrors `isProposalOnly`. */
export function proposalOnlySql(metadata: AnyColumn): SQL {
  return sql`coalesce(${metadata} @> '{"proposalOnly": true}'::jsonb, false)`;
}

/** SQL: the action takes effect through a site release. Mirrors `requiresSiteRelease`. */
export function requiresSiteReleaseSql(action: AnyColumn, metadata: AnyColumn): SQL {
  const offSite = sql.join(
    [...OFF_SITE_ACTIONS].map((name) => sql`${name}`),
    sql`, `,
  );
  return sql`(${action} NOT IN (${offSite}) OR ${proposalOnlySql(metadata)})`;
}

/**
 * SQL for an UPDATE: set these keys on `metadata` and keep every other one, as one
 * atomic expression. Several writers share the column, so none may write back a
 * copy it read earlier.
 */
export function mergeMetadataSql(metadata: AnyColumn, patch: Record<string, unknown>): SQL {
  return sql`coalesce(${metadata}, '{}'::jsonb) || ${JSON.stringify(patch)}::jsonb`;
}
