/* L9_META
 * layer: module
 * role: seo_bot_engine
 * status: active
 */

/**
 * ═══════════════════════════════════════════════════════════════════════════════
 * L9 SEO Bot - Release Candidates (ADR-0022)
 *
 * An accepted proposal waits here for a Website-Bot release. Three readers need
 * the same answer to "which rows, and what do they say":
 *
 *   - the machine route that lists them (`src/api/improvement-proposals.ts`);
 *   - registration, which checks what a release names
 *     (`src/api/clients/improvement-stamps.ts`);
 *   - the lifecycle sweep, which measures a candidate once it is released.
 *
 * So the eligibility rule and the function that turns a row into a sealed
 * proposal exist once. Listing and registration must build the same digest from
 * the same row: that is how SEO-Bot knows a proposal is still what was imported.
 * Everything sealed therefore comes from columns that do not change after the
 * approval, never from the time of the request.
 * ═══════════════════════════════════════════════════════════════════════════════
 */

import {
  boundedUntrustedText,
  IMPROVEMENT_PROPOSAL_SCHEMA,
  IMPROVEMENT_TEXT_LIMITS,
  type ImprovementProposalV1,
  isRoutePath,
  isUtcInstant,
  sealImprovementProposal,
} from "@quantum-l9/bot-interop";
import { type AnyColumn, and, asc, eq, inArray, isNull, type SQL, sql } from "drizzle-orm";
import { getDb, schema } from "../core/database/index.js";
import { bareHost, FORMER_ADDRESSES_KEY, formerHosts } from "../services/client-host.js";
import { proposalOnlySql, requiresSiteReleaseSql } from "./release-stamp.js";
import { normalizePageKey } from "./types.js";

// ─── The rule ────────────────────────────────────────────────────────────────

/**
 * SQL: this row is a site change the release loop may handle.
 *
 * Two kinds are: a row a decision points at, and a proposal-only record. A rule
 * keyed on the action alone would also claim approvals that belong to other
 * modules. Outreach is excluded because no site release can ship it.
 */
export function siteProposalSql(): SQL {
  const { actionLog, intelligenceDecisions } = schema;
  return sql`((${proposalOnlySql(actionLog.metadata)} OR EXISTS (
      SELECT 1 FROM ${intelligenceDecisions}
      WHERE ${intelligenceDecisions.actionLogId} = ${actionLog.id}
    )) AND ${requiresSiteReleaseSql(actionLog.action, actionLog.metadata)})`;
}

/** SQL: an accepted site change nobody has recorded as executed. The sweep's rule and the list's. */
export function releaseCandidateSql(): SQL | undefined {
  const { actionLog } = schema;
  return and(eq(actionLog.status, "approved"), isNull(actionLog.executedAt), siteProposalSql());
}

/** SQL: no release has claimed the row. Any `release` key counts, a malformed one included. */
export function unreleasedSql(metadata: AnyColumn): SQL {
  return sql`${metadata} -> 'release' IS NULL`;
}

// ─── From a row to a sealed proposal ─────────────────────────────────────────

/** What a proposal is sealed from. */
export interface ProposalRow {
  /** `clients.domain` of the row's client: the site the proposal is for. */
  readonly domain: string;
  /** `clients.config.former_addresses` of that row: where the same site was before. */
  readonly formerAddresses: unknown;
  readonly id: string;
  readonly action: string;
  readonly module: string;
  readonly description: string;
  readonly rationale: string;
  readonly options: unknown;
  readonly selectedOption: string | null;
  readonly approvedBy: string | null;
  readonly approvedAt: Date | null;
  readonly metadata: unknown;
  readonly createdAt: Date;
}

/** The `action_log` part of a `ProposalRow`. */
export const proposalColumns = () => {
  const { actionLog } = schema;
  return {
    id: actionLog.id,
    action: actionLog.action,
    module: actionLog.module,
    description: actionLog.description,
    rationale: actionLog.rationale,
    options: actionLog.options,
    selectedOption: actionLog.selectedOption,
    approvedBy: actionLog.approvedBy,
    approvedAt: actionLog.approvedAt,
    metadata: actionLog.metadata,
    createdAt: actionLog.createdAt,
  };
};

/** The `clients` part of a `ProposalRow`. */
export const proposalSiteColumns = () => {
  const { clients } = schema;
  return {
    domain: clients.domain,
    formerAddresses: sql<unknown>`${clients.config} -> ${sql.raw(`'${FORMER_ADDRESSES_KEY}'`)}`,
  };
};

/**
 * A stored page (a full URL or a path) as the route path a release lists:
 * no origin, query, fragment or trailing slash. Throws when it is not one.
 */
export function routePathOf(page: string): string {
  let path = normalizePageKey(page.trim()) ?? "";
  while (path.length > 1 && path.endsWith("/")) path = path.slice(0, -1);
  if (!isRoutePath(path)) throw new Error("its page is not a page path");
  return path;
}

const text = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;

/** The option the operator chose, by what it says and not only by its letter. */
function selectedOptionText(row: ProposalRow): string | undefined {
  const id = text(row.selectedOption);
  if (!id || !Array.isArray(row.options)) return id;
  const chosen = (row.options as Array<Record<string, unknown> | null>).find(
    (option) => String(option?.id) === id,
  );
  return [id, text(chosen?.label), text(chosen?.description)].filter(Boolean).join(": ");
}

/** The contract holds 20 references; two are kept for the other kinds. */
const MAX_OBSERVATION_REFS = 18;

function evidenceRefs(
  metadata: Record<string, unknown>,
  createdAt: Date,
): ImprovementProposalV1["evidence_refs"] {
  const refs: ImprovementProposalV1["evidence_refs"] = [];
  const gapAnalysis = text(metadata.gapAnalysisId);
  if (gapAnalysis && isUtcInstant(metadata.gapAnalysedAt)) {
    refs.push({ kind: "gap_analysis", id: gapAnalysis, observed_at: metadata.gapAnalysedAt });
  }
  // The citation checks behind an FAQ proposal, one reference each.
  const observations = Array.isArray(metadata.observations) ? metadata.observations : [];
  for (const observation of observations.slice(0, MAX_OBSERVATION_REFS)) {
    const { id, observedAt } = (observation ?? {}) as { id?: unknown; observedAt?: unknown };
    const check = text(id);
    if (check && isUtcInstant(observedAt)) {
      refs.push({ kind: "answer_engine_observation", id: check, observed_at: observedAt });
    }
  }
  // The run that scored the opportunity wrote this row, so the row dates it.
  const opportunity = text(metadata.opportunity_fingerprint);
  if (opportunity) {
    refs.push({
      kind: "intelligence_opportunity",
      id: opportunity,
      observed_at: createdAt.toISOString(),
    });
  }
  return refs;
}

/**
 * The sealed proposal for one row. Throws, with a reason an operator can read,
 * when the row cannot be expressed in the shared contract.
 */
export function buildImprovementProposal(
  row: ProposalRow,
  canonicalClientId: string,
): ImprovementProposalV1 {
  if (!row.approvedAt || !row.approvedBy) throw new Error("its approval is not recorded in full");
  const site = bareHost(row.domain);
  if (!site) throw new Error("its client's domain is not a host name");
  const metadata = (row.metadata ?? {}) as Record<string, unknown>;

  const untrusted: ImprovementProposalV1["untrusted_text"] = {
    description: "",
    rationale: "",
    truncated: [],
  };
  const put = (name: keyof typeof IMPROVEMENT_TEXT_LIMITS, value: string | undefined) => {
    if (value === undefined) return;
    const bounded = boundedUntrustedText(value, IMPROVEMENT_TEXT_LIMITS[name]);
    untrusted[name] = bounded.text;
    if (bounded.truncated) untrusted.truncated.push(name);
  };
  put("description", row.description);
  put("rationale", row.rationale);
  put("proposed_value", text(metadata.proposedValue));
  put("selected_option", selectedOptionText(row));

  const page = text(metadata.clientUrl) ?? text(metadata.target_url);
  // Only the path travels, so a page of another host would be read as this site's.
  // A page seen at the site's own former address is this site's.
  if (page && /^[a-z][a-z0-9+.-]*:\/\//i.test(page)) {
    const host = bareHost(page);
    if (host !== site && !(host && formerHosts(row.formerAddresses).includes(host))) {
      throw new Error("its page is on another host than the site");
    }
  }
  const keyword = text(
    boundedUntrustedText(
      text(metadata.keyword) ?? text(metadata.target_keyword) ?? "",
      500,
    ).text.replace(/\s+/g, " "),
  );

  return sealImprovementProposal({
    schema: IMPROVEMENT_PROPOSAL_SCHEMA,
    proposal_id: row.id,
    client_id: canonicalClientId,
    site,
    action: row.action,
    module: row.module,
    proposed_at: row.createdAt.toISOString(),
    target: {
      ...(page ? { page: routePathOf(page) } : {}),
      ...(keyword ? { keyword } : {}),
    },
    untrusted_text: untrusted,
    evidence_refs: evidenceRefs(metadata, row.createdAt),
    approval: {
      approved_by: boundedUntrustedText(row.approvedBy, 200).text,
      approved_at: row.approvedAt.toISOString(),
    },
  });
}

/** Why a row cannot be sent to Website-Bot, or null when it can. */
export function unsealableReason(row: ProposalRow, canonicalClientId: string): string | null {
  try {
    buildImprovementProposal(row, canonicalClientId);
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

// ─── Reading ─────────────────────────────────────────────────────────────────

/**
 * Every client row of one canonical client. Rows are keyed by domain, so a
 * client with two sites has two, and each proposal names the one it is for.
 */
export async function clientRowIds(
  canonicalClientId: string,
  db: Pick<ReturnType<typeof getDb>, "select"> = getDb(),
): Promise<string[]> {
  const rows = await db
    .select({ id: schema.clients.id })
    .from(schema.clients)
    .where(sql`${schema.clients.config} ->> 'canonicalClientId' = ${canonicalClientId}`);
  return rows.map((row) => row.id);
}

/** Where a page of the list ended: the sort key of its last row. */
export interface ListPosition {
  /** ISO instant, UTC, milliseconds. */
  readonly approvedAt: string;
  readonly id: string;
}

/**
 * Accepted proposals of these client rows that no release has claimed, oldest
 * approval first. Reads only.
 *
 * The approval is cut to the milliseconds a JavaScript Date keeps, both in the
 * order and in the comparison: a cursor that lost microseconds would return its
 * own last row again. An approval without a date sorts by the row's age, so it is
 * reached, found unsealable and reported instead of silently never listed.
 */
export async function listReleaseCandidates(
  clientIds: readonly string[],
  limit: number,
  after?: ListPosition,
): Promise<ProposalRow[]> {
  if (clientIds.length === 0) return [];
  const { actionLog, clients } = schema;
  const approvedAt = sql`date_trunc('milliseconds', coalesce(${actionLog.approvedAt}, ${actionLog.createdAt}))`;
  return getDb()
    .select({ ...proposalColumns(), ...proposalSiteColumns() })
    .from(actionLog)
    .innerJoin(clients, eq(clients.id, actionLog.clientId))
    .where(
      and(
        inArray(actionLog.clientId, [...clientIds]),
        releaseCandidateSql(),
        unreleasedSql(actionLog.metadata),
        after
          ? sql`(${approvedAt}, ${actionLog.id}) > ((${after.approvedAt}::timestamptz AT TIME ZONE 'UTC'), ${after.id}::uuid)`
          : undefined,
      ),
    )
    .orderBy(approvedAt, asc(actionLog.id))
    .limit(limit);
}

/** The list position of a row, as `listReleaseCandidates` orders it. */
export function listPositionOf(row: ProposalRow): ListPosition {
  return { approvedAt: (row.approvedAt ?? row.createdAt).toISOString(), id: row.id };
}
