/* L9_META
 * layer: module
 * role: landing_page_evidence
 * status: active
 */

/**
 * What the live check found on each public page, kept with the production release it
 * was checked under (ADR-0029). The verifier's findings only went out as alerts; this
 * keeps them per page, so that a caller can be told whether a page is verified.
 *
 * Append-only `job_executions` rows (job name LANDING_EVIDENCE_JOB), beside the link
 * graph and the transport snapshots. No migration. This module only INSERTs and SELECTs.
 *
 * A verdict belongs to one release. It is kept only when the check used that release's own
 * site spec and the release is still the client's recorded one when the check ends, and it is
 * read only for that release. The config a check runs on names the release, so the release was
 * recorded before the check began.
 */

import { and, desc, eq, sql } from "drizzle-orm";
import {
  type LastProductionRelease,
  readLastProductionRelease,
  samePage,
} from "../../api/clients/improvement-stamps.js";
import { getDb, schema } from "../../core/database/index.js";
import type { SiteSpec } from "./discoverability-site-spec.js";
import type { DiscoverabilityReport } from "./discoverability-verifier.js";
import { TRANSPORT_CHECK_IDS } from "./transport-checks.js";

export const LANDING_EVIDENCE_JOB = "vitals:verify-discoverability:pages";

/** The check runs every 12 hours. A verdict outlives one missed run, and not two. */
export const VERDICT_VALID_MS = 26 * 3_600_000;

/** A release queues its own check. Until this long after it was recorded, one may still be running. */
export const FIRST_CHECK_MS = 2 * 3_600_000;

/** Rows read back for one release: far more than runs fit into VERDICT_VALID_MS. */
const MAX_ROWS = 50;

export type PageVerification = "pass" | "fail" | "not_run";

export interface PageVerdict {
  readonly url: string;
  readonly verification: PageVerification;
  /** Ids of the check contract that failed, or could not be evaluated. */
  readonly checks: readonly string[];
}

export interface StoredEvidence {
  readonly checkedAt: string;
  readonly checkContractVersion: string;
  readonly pages: readonly PageVerdict[];
}

/** Checks of the origin's TLS and redirects hold for every page of it; mixed content is one page's. */
const ofOrigin = (checkId: string) =>
  checkId.startsWith("transport.") && checkId !== TRANSPORT_CHECK_IDS.noMixedContent;

/**
 * One verdict per public page: every finding that names the page, and every transport
 * finding of its origin. Findings about robots.txt, a sitemap file or two pages
 * together name no page and are not in it. A page behind a login is no landing page
 * and gets none: its check passes when the page can NOT be read.
 */
export function pageVerdicts(
  spec: SiteSpec,
  { findings, transport }: Pick<DiscoverabilityReport, "findings" | "transport">,
): PageVerdict[] {
  const origin = new URL(spec.origin);
  return spec.pages
    .filter((page) => !page.protected)
    .map(({ path }) => {
      const { href: url } = new URL(path, origin);
      const mine = findings.filter((f) => f.url === url || ofOrigin(f.checkId));
      const failed = mine.filter(({ status }) => status === "fail");
      const verification = failed.length > 0 ? "fail" : mine.length > 0 ? "not_run" : "pass";
      // A check contract without transport checks (1.1.0) says nothing about the origin.
      if (verification === "pass" && !transport)
        return { url, verification: "not_run", checks: ["transport"] };
      const checks = [...new Set((failed.length > 0 ? failed : mine).map((f) => f.checkId))];
      return { url, verification, checks: checks.sort() };
    });
}

/** A route, whether its path was written encoded or with a closing slash, or not. */
const routeOf = (path: string) => samePage(path.replace(/\/$/, "") || "/");

export interface LandingEvidenceStore {
  /** The production release the client's row records now. */
  currentRelease(clientId: string): Promise<LastProductionRelease | null>;
  record(clientId: string, contractId: string, evidence: StoredEvidence): Promise<void>;
  /** The checks of one release, newest first. */
  ofRelease(clientId: string, contractId: string): Promise<StoredEvidence[]>;
}

function evidenceFromMetadata(metadata: unknown): StoredEvidence | null {
  const row = metadata as (Partial<StoredEvidence> & { kind?: unknown }) | null;
  if (row?.kind !== "landing_evidence" || typeof row.checkedAt !== "string") return null;
  if (typeof row.checkContractVersion !== "string" || !Array.isArray(row.pages)) return null;
  const { checkedAt, checkContractVersion, pages } = row;
  return { checkedAt, checkContractVersion, pages };
}

export class JobExecutionLandingEvidenceStore implements LandingEvidenceStore {
  async currentRelease(clientId: string): Promise<LastProductionRelease | null> {
    const [client] = await getDb()
      .select({ config: schema.clients.config })
      .from(schema.clients)
      .where(eq(schema.clients.id, clientId))
      .limit(1);
    return readLastProductionRelease(client?.config);
  }

  async record(clientId: string, contractId: string, evidence: StoredEvidence): Promise<void> {
    const at = new Date(evidence.checkedAt);
    await getDb()
      .insert(schema.jobExecutions)
      .values({
        jobName: LANDING_EVIDENCE_JOB,
        clientId,
        status: "completed",
        startedAt: at,
        completedAt: at,
        durationMs: 0,
        metadata: { kind: "landing_evidence", contractId, ...evidence },
      });
  }

  async ofRelease(clientId: string, contractId: string): Promise<StoredEvidence[]> {
    const { jobExecutions } = schema;
    const rows = await getDb()
      .select({ metadata: jobExecutions.metadata })
      .from(jobExecutions)
      .where(
        and(
          eq(jobExecutions.jobName, LANDING_EVIDENCE_JOB),
          eq(jobExecutions.clientId, clientId),
          sql`${jobExecutions.metadata} ->> 'contractId' = ${contractId}`,
        ),
      )
      .orderBy(desc(jobExecutions.startedAt))
      .limit(MAX_ROWS);
    return rows.flatMap(({ metadata }) => evidenceFromMetadata(metadata) ?? []);
  }
}

/**
 * Keep what one check found, under the release it checked. Returns why it kept nothing.
 * The verdict is dated from the start of the check: a page is never newer than when it
 * was asked for.
 */
export async function recordLandingEvidence(
  store: LandingEvidenceStore,
  check: {
    clientId: string;
    /** The config the check ran on. */
    clientConfig: unknown;
    startedAt: Date;
    spec: SiteSpec;
    report: Pick<DiscoverabilityReport, "findings" | "transport" | "contractVersion">;
  },
): Promise<"recorded" | "no_release" | "other_site_spec" | "release_changed"> {
  const checked = readLastProductionRelease(check.clientConfig);
  if (!checked || checked.withdrawn) return "no_release";
  // A preview replaces the stored site spec and not the live site. Judged by the preview's
  // spec, the live pages would fail for facts they never claimed.
  const { discoverability } = check.clientConfig as {
    discoverability?: { site_spec_digest?: unknown };
  };
  if (!checked.siteSpec || discoverability?.site_spec_digest !== checked.siteSpec.digest)
    return "other_site_spec";
  const current = await store.currentRelease(check.clientId);
  if (current?.contractId !== checked.contractId || current.withdrawn) return "release_changed";
  await store.record(check.clientId, checked.contractId, {
    checkedAt: check.startedAt.toISOString(),
    checkContractVersion: check.report.contractVersion,
    pages: pageVerdicts(check.spec, check.report),
  });
  return "recorded";
}

export type LandingEvidence =
  | {
      readonly outcome: "found";
      readonly release: LastProductionRelease;
      readonly contentDigest: string;
      readonly verdict: PageVerdict;
      readonly checkedAt: Date;
      readonly validUntil: Date;
      readonly checkContractVersion: string;
    }
  | {
      readonly outcome: "missing";
      readonly reason: "no_release" | "release_withdrawn" | "page_not_in_release" | "not_verified";
    }
  /** The release is new and its first check has not answered yet. */
  | { readonly outcome: "unavailable"; readonly reason: "verification_pending" };

/** The address of a page on this origin, without a login, query or fragment, or null. */
export function pageAddress(url: string, siteOrigin: string): string | null {
  if (!URL.canParse(url)) return null;
  const { protocol, pathname, href } = new URL(url);
  return protocol === "https:" && href === `${siteOrigin}${pathname}` ? href : null;
}

/**
 * What SEO-Bot verified about one page of the client's current production release.
 *
 * The newest check that decided the page answers. One that could not evaluate it (a
 * timeout) says nothing new, so an earlier decision stands until it expires. An expired
 * verdict is returned with its own dates: judging it is the caller's.
 */
export async function landingEvidence(
  clientId: string,
  url: string,
  now: Date,
  store: LandingEvidenceStore = new JobExecutionLandingEvidenceStore(),
): Promise<LandingEvidence> {
  const release = await store.currentRelease(clientId);
  if (!release) return { outcome: "missing", reason: "no_release" };
  if (release.withdrawn) return { outcome: "missing", reason: "release_withdrawn" };

  // Released without a site spec, it has nothing it could be checked against.
  if (!release.siteSpec) return { outcome: "missing", reason: "not_verified" };

  // A handoff names routes without a closing slash; the site spec, and so a verdict, names the
  // address itself. The route may match either way, the verdict only as asked.
  const { origin } = new URL(release.siteSpec.origin);
  const page = pageAddress(url, origin);
  const route =
    page && release.routes.find(({ path }) => routeOf(path) === routeOf(new URL(page).pathname));
  if (!page || !route) return { outcome: "missing", reason: "page_not_in_release" };

  const evidences = await store.ofRelease(clientId, release.contractId);
  const checks = evidences.flatMap((evidence) => {
    const verdict = evidence.pages.find((item) => item.url === page);
    return verdict ? [{ evidence, verdict }] : [];
  });
  if (evidences.length > 0 && checks.length === 0)
    return { outcome: "missing", reason: "not_verified" };
  const decided = checks.find(({ verdict }) => verdict.verification !== "not_run");
  if (!decided) {
    const recordedAt = Date.parse(release.recordedAt ?? release.readyAt);
    if (now.getTime() < recordedAt + FIRST_CHECK_MS)
      return { outcome: "unavailable", reason: "verification_pending" };
  }
  const answer = decided ?? checks[0];
  if (!answer) return { outcome: "missing", reason: "not_verified" };
  const checkedAt = new Date(answer.evidence.checkedAt);
  return {
    outcome: "found",
    release,
    contentDigest: route.content_digest,
    verdict: answer.verdict,
    checkedAt,
    validUntil: new Date(checkedAt.getTime() + VERDICT_VALID_MS),
    checkContractVersion: answer.evidence.checkContractVersion,
  };
}
