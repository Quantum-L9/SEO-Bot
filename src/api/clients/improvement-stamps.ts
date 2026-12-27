/* L9_META
 * layer: api
 * role: improvement_release_recording
 * status: active
 */

/**
 * What a registered release does to the proposals its handoff names (ADR-0022
 * decision 3): each one is checked, and the ones this release really shipped are
 * stamped as released. The lifecycle sweep measures them from that stamp.
 *
 * Only the stamp is written here. `status` and `executed_at` belong to the sweep.
 *
 * A refused proposal never fails the registration: the site is live whatever it
 * was built from, so every refusal is an answer and not an error.
 */

import type {
  ImprovementOutcome,
  ImprovementRef,
  ImprovementResult,
  WebsiteFactoryHandoffV3,
} from "@quantum-l9/bot-interop";
import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import { type getDb, schema } from "../../core/database/index.js";
import {
  buildImprovementProposal,
  type ProposalRow,
  proposalColumns,
  siteProposalSql,
  unreleasedSql,
} from "../../intelligence/release-candidates.js";
import {
  mergeMetadataSql,
  type ReleaseLabel,
  withdrawnReleases,
} from "../../intelligence/release-stamp.js";

type Release = NonNullable<WebsiteFactoryHandoffV3["release"]>;

/** How far ahead of this server's clock `release.ready_at` may be. */
export const READY_AT_MAX_AHEAD_MS = 5 * 60_000;

/**
 * Actions whose effect the page digest leaves out by design. It covers the title,
 * description, robots tag, headings, visible text, link targets, image alt text
 * and structured data, and not robots.txt, redirects, canonical, file names or
 * loading behaviour. An unchanged digest says nothing about these.
 */
const INVISIBLE_IN_PAGE_CONTENT: ReadonlySet<string> = new Set([
  "robots_txt_update",
  "sitemap_regenerate",
  "canonical_tag_set",
  "url_slug_change",
  "page_redirect_301",
  "url_redirect",
  "page_deletion",
  "service_page_merge",
  "page_speed_optimization",
  "css_performance_fix",
]);

// ─── The last production release ─────────────────────────────────────────────

/** How this release's pages compare with the production release before it. */
export interface PageComparison {
  /** Contract id of the release compared with; null when there was none. */
  readonly comparedWith: string | null;
  /** Why there was none, when a later production release is the reason. */
  readonly lastNotEarlier?: true;
  /** Pages whose content is identical to that release. */
  readonly unchanged: readonly string[];
  /** Pages that release had. */
  readonly known: readonly string[];
}

/**
 * `clients.config.last_production_release`.
 *
 * The comparison is kept with the release because a repeat of the same handoff
 * must be judged as it was the first time, and by then the release it was
 * compared with has been replaced by this one.
 */
export interface LastProductionRelease {
  readonly contractId: string;
  readonly readyAt: string;
  readonly routes: Release["routes"];
  readonly comparison: PageComparison;
  /** Set when the operator reports that the release was withdrawn. */
  readonly withdrawn?: boolean;
  /** When this server stored the release. Absent on one stored before ADR-0029. */
  readonly recordedAt?: string;
  /** The site spec it came with. A later preview replaces the client's stored spec, not this. */
  readonly siteSpec?: { readonly origin: string; readonly digest: string };
}

const NO_BASELINE: PageComparison = { comparedWith: null, unchanged: [], known: [] };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isTextList = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

/** The stored record, or null when absent or not what this module writes. */
export function readLastProductionRelease(config: unknown): LastProductionRelease | null {
  const stored = isRecord(config) ? config.last_production_release : undefined;
  if (!isRecord(stored)) return null;
  const { contractId, readyAt, routes, comparison, withdrawn, recordedAt, siteSpec } = stored;
  if (typeof contractId !== "string" || typeof readyAt !== "string") return null;
  if (Number.isNaN(Date.parse(readyAt)) || !Array.isArray(routes)) return null;
  const pages = routes.filter(
    (route): route is Release["routes"][number] =>
      isRecord(route) && typeof route.path === "string" && typeof route.content_digest === "string",
  );
  const compared =
    isRecord(comparison) &&
    typeof comparison.comparedWith === "string" &&
    isTextList(comparison.unchanged) &&
    isTextList(comparison.known)
      ? {
          comparedWith: comparison.comparedWith,
          unchanged: comparison.unchanged,
          known: comparison.known,
        }
      : NO_BASELINE;
  return {
    contractId,
    readyAt,
    routes: pages,
    comparison: compared,
    ...(withdrawn === true ? { withdrawn } : {}),
    ...(typeof recordedAt === "string" && !Number.isNaN(Date.parse(recordedAt))
      ? { recordedAt }
      : {}),
    ...(isRecord(siteSpec) &&
    typeof siteSpec.digest === "string" &&
    typeof siteSpec.origin === "string" &&
    URL.canParse(siteSpec.origin)
      ? { siteSpec: { origin: siteSpec.origin, digest: siteSpec.digest } }
      : {}),
  };
}

/** One page, whether its path was written encoded or not. */
export function samePage(path: string): string {
  try {
    return decodeURI(path);
  } catch {
    return path;
  }
}

/**
 * How a release compares with the last production release, and the record to store
 * for it. No record means the stored one stands: this release is a preview, is
 * that release already, or did not go live after it.
 */
export function productionRelease(
  contract: Pick<WebsiteFactoryHandoffV3, "contract_id" | "release">,
  storedConfig: unknown,
): { comparison: PageComparison; record?: LastProductionRelease } {
  const { release, contract_id: contractId } = contract;
  if (release?.target !== "production") return { comparison: NO_BASELINE };

  const previous = readLastProductionRelease(storedConfig);
  if (previous?.contractId === contractId) return { comparison: previous.comparison };
  if (previous && Date.parse(previous.readyAt) >= Date.parse(release.ready_at)) {
    return { comparison: { ...NO_BASELINE, lastNotEarlier: true } };
  }

  let comparison = NO_BASELINE;
  // After a withdrawal the site shows some earlier release nobody recorded.
  if (previous && !previous.withdrawn) {
    const before = new Map(previous.routes.map((r) => [samePage(r.path), r.content_digest]));
    comparison = {
      comparedWith: previous.contractId,
      unchanged: release.routes
        .filter((route) => before.get(samePage(route.path)) === route.content_digest)
        .map((route) => route.path),
      known: previous.routes.map((route) => route.path),
    };
  }
  return {
    comparison,
    record: { contractId, readyAt: release.ready_at, routes: release.routes, comparison },
  };
}

// ─── The checks ──────────────────────────────────────────────────────────────

/** A row of one of this client's sites, as the checks need it. */
export interface NamedProposalRow extends ProposalRow {
  readonly status: string;
  readonly executedAt: Date | null;
  /** A site change this plane may release and measure (`siteProposalSql`). */
  readonly siteProposal: boolean;
}

type Judgement =
  | {
      readonly outcome: "stamped";
      readonly label?: ReleaseLabel;
      /** The page the proposal names is not in this release. */
      readonly pageAbsent?: true;
    }
  | { readonly outcome: Exclude<ImprovementOutcome, "stamped">; readonly detail?: string };

/** Whether the page the proposal names changed in this release. */
function judgePage(
  action: string,
  page: string | undefined,
  release: Release,
  comparison: PageComparison,
): Judgement {
  const declared: Judgement = { outcome: "stamped", label: "operator_declared" };
  if (page === undefined) return declared;

  const has = (paths: readonly string[]) => paths.some((path) => samePage(path) === samePage(page));
  if (!has(release.routes.map((route) => route.path))) {
    // Removed or redirected by this release, or a page nobody has seen.
    const explained = INVISIBLE_IN_PAGE_CONTENT.has(action) || has(comparison.known);
    return {
      outcome: "stamped",
      label: explained ? "operator_declared" : "page_not_in_release",
      pageAbsent: true,
    };
  }
  if (INVISIBLE_IN_PAGE_CONTENT.has(action)) return declared;
  if (comparison.comparedWith === null) {
    return {
      outcome: "stamped",
      label: comparison.lastNotEarlier ? "last_release_not_earlier" : "no_baseline",
    };
  }
  // A page this release has for the first time.
  if (!has(comparison.known)) return declared;
  return has(comparison.unchanged)
    ? { outcome: "page_unchanged", detail: `${page} is identical to the last production release` }
    : { outcome: "stamped" };
}

/**
 * What this release does to one proposal. The first check that fails is the
 * answer, in the contract's order.
 */
export function judgeImprovement(
  row: NamedProposalRow | undefined,
  ref: ImprovementRef,
  contract: { client: { id: string }; contract_id: string; release: Release },
  comparison: PageComparison,
): Judgement {
  const { release, contract_id: contractId } = contract;
  if (!row?.siteProposal) return { outcome: "unknown" };
  if (row.status !== "approved") return { outcome: "not_approved" };
  if (withdrawnReleases(row.metadata).includes(contractId)) {
    return { outcome: "not_approved", detail: "this release was withdrawn" };
  }

  let page: string | undefined;
  try {
    const proposal = buildImprovementProposal(row, contract.client.id);
    if (proposal.integrity.payload_digest !== ref.payload_digest) {
      return { outcome: "changed_since_import" };
    }
    page = proposal.target.page;
  } catch {
    // It cannot be sealed as it is now, so it is not what was imported.
    return { outcome: "changed_since_import" };
  }

  if (release.target !== "production") return { outcome: "not_production" };
  const readyAt = new Date(release.ready_at);
  // The seal above needs an approval date, so it is set.
  if (!row.approvedAt || row.approvedAt > readyAt || row.createdAt > readyAt) {
    return { outcome: "accepted_after_release" };
  }

  const stamped = (row.metadata as { release?: unknown } | null)?.release;
  if (stamped !== undefined) {
    return isRecord(stamped) && stamped.contractId === contractId
      ? { outcome: "already_stamped" }
      : { outcome: "released_elsewhere" };
  }
  if (row.executedAt !== null) {
    return { outcome: "not_approved", detail: "it is already recorded as done" };
  }
  return judgePage(row.action, page, release, comparison);
}

/**
 * Check every proposal the handoff names and stamp the ones it shipped, in the
 * caller's transaction. One result per reference, in the handoff's order.
 *
 * `site` is the client row the handoff registers. A release ships one site, so a
 * proposal for another site of the same client is as unknown to it as another
 * client's: such rows are never read, and answer like rows that do not exist.
 *
 * The rows are locked before they are judged, in id order. Another release that
 * names the same proposal, the sweep and an operator's click all wait, and then
 * see what was decided here.
 */
export async function stampImprovements(
  tx: Pick<ReturnType<typeof getDb>, "select" | "update">,
  contract: WebsiteFactoryHandoffV3,
  site: Pick<ProposalRow, "domain" | "formerAddresses"> & { readonly id: string },
  comparison: PageComparison,
): Promise<ImprovementResult[]> {
  const { release, improvement_refs: refs = [] } = contract;
  if (!release || refs.length === 0) return [];
  const { actionLog } = schema;

  const rows = await tx
    .select({
      ...proposalColumns(),
      status: actionLog.status,
      executedAt: actionLog.executedAt,
      siteProposal: sql<boolean>`${siteProposalSql()}`,
    })
    .from(actionLog)
    .where(
      and(
        eq(actionLog.clientId, site.id),
        inArray(
          actionLog.id,
          refs.map((ref) => ref.proposal_id),
        ),
      ),
    )
    .orderBy(asc(actionLog.id))
    .for("update");
  const byId = new Map(
    rows.map((row) => [
      row.id,
      { ...row, domain: site.domain, formerAddresses: site.formerAddresses },
    ]),
  );

  const results: ImprovementResult[] = [];
  for (const ref of refs) {
    const judged = judgeImprovement(
      byId.get(ref.proposal_id),
      ref,
      { ...contract, release },
      comparison,
    );
    let detail: string | undefined;
    if (judged.outcome === "stamped") {
      detail = judged.label;
      const written = await tx
        .update(actionLog)
        .set({
          metadata: mergeMetadataSql(actionLog.metadata, {
            release: { contractId: contract.contract_id, releasedAt: release.ready_at },
            ...(judged.label ? { release_label: judged.label } : {}),
            ...(judged.pageAbsent ? { release_page_absent: true } : {}),
          }),
        })
        .where(
          and(
            eq(actionLog.id, ref.proposal_id),
            eq(actionLog.clientId, site.id),
            eq(actionLog.status, "approved"),
            isNull(actionLog.executedAt),
            unreleasedSql(actionLog.metadata),
          ),
        )
        .returning({ id: actionLog.id });
      // The row is locked, so this cannot happen; claiming a stamp that was not
      // written would. Throwing takes the whole registration back.
      if (written.length !== 1) throw new Error(`proposal ${ref.proposal_id} was not stamped`);
    } else {
      detail = judged.detail;
    }
    results.push({
      proposal_id: ref.proposal_id,
      outcome: judged.outcome,
      ...(detail ? { detail } : {}),
    });
  }
  return results;
}
