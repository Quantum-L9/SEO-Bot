/* L9_META
 * layer: module
 * role: seo_bot_engine
 * status: active
 */

/**
 * ═══════════════════════════════════════════════════════════════════════════════
 * L9 SEO Bot - Taking an Acceptance or a Release Back (ADR-0022)
 *
 * Two records an operator can take back, both from the approvals page:
 *
 *   - an ACCEPTANCE, while the proposal waits for a release. It returns to the
 *     pending queue and Website-Bot can no longer import it;
 *   - a RELEASE, when the site was rolled back. SEO-Bot cannot see a rollback, so
 *     a person says so. The release took every proposal it contained with it, so
 *     all of them lose their stamp together: leaving one behind would measure a
 *     change that is no longer live.
 *
 * Nothing is deleted. What was taken back, by whom and when, is appended to the
 * row's metadata, and a closed measurement stays as an inconclusive one.
 * ═══════════════════════════════════════════════════════════════════════════════
 */

import { and, asc, eq, inArray, isNull, notInArray, or, sql } from "drizzle-orm";
import { getDb, schema } from "../core/database/index.js";
import { createModuleLogger } from "../core/logger.js";
import { releaseCandidateSql, unreleasedSql } from "./release-candidates.js";
import type { ReleaseWithdrawal } from "./release-stamp.js";

const logger = createModuleLogger("intelligence:release-withdrawal");

/** Append one entry to a history list in `metadata`, as part of an UPDATE. */
const appended = (key: string, entry: Record<string, unknown>) =>
  sql`jsonb_build_object(${key}::text,
    coalesce(${schema.actionLog.metadata} -> ${key}, '[]'::jsonb)
      || jsonb_build_array(${JSON.stringify(entry)}::jsonb))`;

/**
 * Return an accepted proposal to the pending queue. False when it is no longer
 * waiting: never accepted, already released, or withdrawn by someone else.
 */
export async function withdrawAcceptance(
  actionLogId: string,
  by: string,
  now: Date = new Date(),
): Promise<boolean> {
  const { actionLog } = schema;
  const returned = await getDb().transaction(async (tx) => {
    const [row] = await tx
      .select({
        approvedBy: actionLog.approvedBy,
        approvedAt: actionLog.approvedAt,
        selectedOption: actionLog.selectedOption,
      })
      .from(actionLog)
      .where(
        and(
          eq(actionLog.id, actionLogId),
          releaseCandidateSql(),
          unreleasedSql(actionLog.metadata),
        ),
      )
      .for("update");
    if (!row) return false;
    await tx
      .update(actionLog)
      .set({
        status: "pending_approval",
        approvedBy: null,
        approvedAt: null,
        selectedOption: null,
        metadata: sql`coalesce(${actionLog.metadata}, '{}'::jsonb) || ${appended(
          "acceptance_withdrawals",
          {
            by,
            at: now.toISOString(),
            approvedBy: row.approvedBy,
            approvedAt: row.approvedAt?.toISOString() ?? null,
            selectedOption: row.selectedOption,
          },
        )}`,
      })
      .where(eq(actionLog.id, actionLogId));
    return true;
  });
  if (returned) logger.info({ actionLogId, by }, "Acceptance withdrawn");
  return returned;
}

export type ReleaseWithdrawalResult =
  /** `proposals` returned to the waiting list. */
  | { readonly status: "withdrawn"; readonly contractId: string | null; readonly proposals: number }
  /** The proposal carries no release: never released, or already withdrawn. */
  | { readonly status: "not_released" }
  /** A measurement of this release already has its verdict. */
  | { readonly status: "measured" };

const contractOf = (metadata: unknown): string | null => {
  const id = (metadata as { release?: { contractId?: unknown } } | null)?.release?.contractId;
  return typeof id === "string" ? id : null;
};

/** Whether the last recorded release is the withdrawn one, or went live at or after it. */
function wentLiveNoEarlier(
  last: { readyAt?: unknown; contractId?: unknown },
  metadata: unknown,
  contractId: string | null,
): boolean {
  if (last.contractId === contractId) return true;
  const releasedAt = (metadata as { release?: { releasedAt?: unknown } } | null)?.release
    ?.releasedAt;
  // An unreadable time compares false: nothing says the last release was undone.
  return Date.parse(String(last.readyAt)) >= Date.parse(String(releasedAt));
}

/**
 * Record that the release behind this proposal was withdrawn.
 *
 * Refused once any measurement of it has a verdict. That verdict describes a
 * period in which the change was live; it may be in governed memory and may have
 * closed the opportunity, and taking the stamp back would leave both standing on
 * nothing.
 *
 * Locks are taken in one order, the client then proposals by id then experiments,
 * the order registration uses, so two operators or a registration can only wait.
 * The client comes first for another reason too: a repeat of this release's handoff
 * may be stamping a proposal right now, and only waiting for it shows that stamp.
 */
export async function withdrawRelease(
  actionLogId: string,
  by: string,
  now: Date = new Date(),
): Promise<ReleaseWithdrawalResult> {
  const { actionLog, actionOutcomes, clients, intelligenceExperiments: experiments } = schema;
  const at = now.toISOString();

  const result = await getDb().transaction(async (tx): Promise<ReleaseWithdrawalResult> => {
    const [named] = await tx
      .select({ clientId: actionLog.clientId, metadata: actionLog.metadata })
      .from(actionLog)
      .where(eq(actionLog.id, actionLogId))
      .limit(1);
    if (!named) return { status: "not_released" };
    // A release ships one site, so everything it stamped belongs to this client row.
    const { clientId } = named;
    const contractId = contractOf(named.metadata);
    const [client] = await tx
      .select({
        last: sql<{
          readyAt?: unknown;
          contractId?: unknown;
        } | null>`${clients.config} -> 'last_production_release'`,
      })
      .from(clients)
      .where(eq(clients.id, clientId))
      .for("no key update");

    const rows = await tx
      .select({ id: actionLog.id, metadata: actionLog.metadata })
      .from(actionLog)
      .where(
        and(
          eq(actionLog.clientId, clientId),
          eq(actionLog.status, "approved"),
          sql`${actionLog.metadata} -> 'release' IS NOT NULL`,
          or(
            eq(actionLog.id, actionLogId),
            sql`${actionLog.metadata} #>> '{release,contractId}' = ${contractId}`,
          ),
        ),
      )
      .orderBy(asc(actionLog.id))
      .for("update");
    // Read again under the lock: someone else may have withdrawn it meanwhile.
    const target = rows.find((row) => row.id === actionLogId);
    if (!target || contractOf(target.metadata) !== contractId) return { status: "not_released" };

    const experimentOf = (metadata: unknown): string | null => {
      const id = (metadata as { experiment_id?: unknown }).experiment_id;
      return typeof id === "string" ? id : null;
    };
    const experimentIds = [...new Set(rows.flatMap((row) => experimentOf(row.metadata) ?? []))];
    const windows =
      experimentIds.length === 0
        ? []
        : await tx
            .select({
              id: experiments.id,
              status: experiments.status,
              result: experiments.result,
              actionOutcomeId: experiments.actionOutcomeId,
            })
            .from(experiments)
            .where(inArray(experiments.id, experimentIds))
            .orderBy(asc(experiments.id))
            .for("update");
    if (windows.some(({ result }) => (result as { verdict?: unknown } | null)?.verdict)) {
      return { status: "measured" };
    }

    if (windows.length > 0) {
      const learnings =
        "INCONCLUSIVE: the release was withdrawn before its measurement ended. No learning recorded.";
      const windowIds = windows.map((window) => window.id);
      await tx
        .update(experiments)
        .set({
          status: "inconclusive",
          result: sql`${experiments.result} || ${JSON.stringify({
            verdict: "inconclusive",
            learnings,
            withdrawn: { by, at },
          })}::jsonb`,
        })
        .where(inArray(experiments.id, windowIds));
      // `measured_at` and `success` stay empty, so memory never learns from it.
      const outcomeIds = windows.flatMap((window) => window.actionOutcomeId ?? []);
      if (outcomeIds.length > 0) {
        await tx
          .update(actionOutcomes)
          .set({ learnings })
          .where(and(inArray(actionOutcomes.id, outcomeIds), isNull(actionOutcomes.measuredAt)));
      }
      // Another release that went live at the same instant shares the window. It was
      // not withdrawn, so its proposals go back to the sweep for a window of their own.
      await tx
        .update(actionLog)
        .set({
          executedAt: null,
          executionResult: null,
          metadata: sql`${actionLog.metadata} - 'experiment_id'`,
        })
        .where(
          and(
            eq(actionLog.clientId, clientId),
            inArray(sql`${actionLog.metadata} ->> 'experiment_id'`, windowIds),
            notInArray(
              actionLog.id,
              rows.map((row) => row.id),
            ),
          ),
        );
    }

    for (const row of rows) {
      const stamp = row.metadata as { release?: { releasedAt?: unknown }; release_label?: unknown };
      const entry: ReleaseWithdrawal = {
        contractId,
        releasedAt: typeof stamp.release?.releasedAt === "string" ? stamp.release.releasedAt : null,
        label: typeof stamp.release_label === "string" ? stamp.release_label : null,
        experimentId: experimentOf(row.metadata),
        by,
        at,
      };
      await tx
        .update(actionLog)
        .set({
          executedAt: null,
          executionResult: null,
          metadata: sql`(${actionLog.metadata} - 'release' - 'release_label'
            - 'release_page_absent' - 'experiment_id' - 'measurement_deferred_at') || ${appended("release_withdrawals", { ...entry })}`,
        })
        .where(eq(actionLog.id, row.id));
    }

    // A rollback past this release also undid every later one, whether or not it
    // named a proposal. The site no longer shows the last recorded release, so the
    // next one is not compared with it.
    if (client?.last && wentLiveNoEarlier(client.last, target.metadata, contractId)) {
      await tx
        .update(clients)
        .set({
          config: sql`jsonb_set(${clients.config}, '{last_production_release,withdrawn}', 'true'::jsonb)`,
        })
        .where(eq(clients.id, clientId));
    }
    return { status: "withdrawn", contractId, proposals: rows.length };
  });

  logger.info({ actionLogId, by, ...result }, "Release withdrawal handled");
  return result;
}
