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
 * does not parse is no stamp, and the proposal stays unmeasured.
 *
 * The same check exists twice on purpose. `readReleaseStamp` is the authority.
 * `releaseStampedBy` states it in SQL so that a sweep with a LIMIT never spends
 * its slots on rows that are not ready. Both use one pattern, so they agree.
 * ═══════════════════════════════════════════════════════════════════════════════
 */

import { type AnyColumn, type SQL, sql } from "drizzle-orm";
import { SELF_PERFORMED_ACTIONS } from "./action-effects.js";

export interface ReleaseStamp {
  /** Id of the Website-Bot release contract that shipped the change. */
  readonly contractId: string;
  /** Instant the release went live: ISO 8601, `Z` or a numeric offset. */
  readonly releasedAt: string;
}

/**
 * A real calendar instant in this century, with a zone. Written without
 * lookarounds or non-capturing groups so JavaScript and Postgres read it alike,
 * and strict about day-of-month so the `::timestamptz` cast below cannot raise.
 */
const RELEASED_AT_PATTERN =
  "^(20([02468][048]|[13579][26])-02-29" +
  "|20[0-9][0-9]-(" +
  "(0[13578]|1[02])-(0[1-9]|[12][0-9]|3[01])" +
  "|(0[469]|11)-(0[1-9]|[12][0-9]|30)" +
  "|02-(0[1-9]|1[0-9]|2[0-8])" +
  "))T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]([.][0-9]{1,9})?" +
  "(Z|[+-](0[0-9]|1[0-4]):[0-5][0-9])$";

const RELEASED_AT = new RegExp(RELEASED_AT_PATTERN);

/** The release stamp on an `action_log.metadata` value, or null when absent or malformed. */
export function readReleaseStamp(metadata: unknown): ReleaseStamp | null {
  const release = (metadata as { release?: unknown } | null | undefined)?.release;
  if (typeof release !== "object" || release === null) return null;

  const { contractId, releasedAt } = release as Record<string, unknown>;
  if (typeof contractId !== "string" || !/[^ ]/.test(contractId)) return null;
  if (typeof releasedAt !== "string" || !RELEASED_AT.test(releasedAt)) return null;
  return { contractId, releasedAt };
}

/**
 * SQL: the row carries a well-formed stamp whose release happened by `now`.
 *
 * A stamp dated in the future names a release that has not happened, so the row
 * waits. The CASE is load-bearing: Postgres may evaluate AND operands in any
 * order, and casting a malformed string would fail the whole statement.
 */
export function releaseStampedBy(metadata: AnyColumn, now: Date): SQL {
  const contractId = sql`${metadata} #> '{release,contractId}'`;
  const releasedAt = sql`${metadata} #> '{release,releasedAt}'`;
  const releasedAtText = sql`${metadata} #>> '{release,releasedAt}'`;
  return sql`(CASE
    WHEN jsonb_typeof(${contractId}) = 'string'
      AND btrim(${metadata} #>> '{release,contractId}') <> ''
      AND jsonb_typeof(${releasedAt}) = 'string'
      AND ${releasedAtText} ~ ${RELEASED_AT_PATTERN}
    THEN (${releasedAtText})::timestamptz <= ${now.toISOString()}::timestamptz
    ELSE false
  END)`;
}

/** SQL: the record was logged as proposal-only. Mirrors `isProposalOnly`. */
export function proposalOnlySql(metadata: AnyColumn): SQL {
  return sql`coalesce(${metadata} @> '{"proposalOnly": true}'::jsonb, false)`;
}

/** SQL: the action needs a site release to take effect. Mirrors `requiresSiteRelease`. */
export function requiresSiteReleaseSql(action: AnyColumn, metadata: AnyColumn): SQL {
  const selfPerformed = sql.join(
    [...SELF_PERFORMED_ACTIONS].map((name) => sql`${name}`),
    sql`, `,
  );
  return sql`(${action} NOT IN (${selfPerformed}) OR ${proposalOnlySql(metadata)})`;
}
