/* L9_META
 * layer: module
 * role: seo_bot_engine
 * status: active
 */

/**
 * ═══════════════════════════════════════════════════════════════════════════════
 * L9 SEO Bot - Module 2: Web Vitals Tracker
 *
 * Three sources, kept apart:
 * 1. PageSpeed Insights: one lab run per page and device
 * 2. Chrome UX Report: 28 days of real Chrome visits, per page and per origin
 * 3. The site's own web_vitals events in PostHog: 7 days of real visits
 *
 * Every reading is stored with what it is of (page or origin, device), over which
 * days, at which percentile, and whether the provider had anything to say.
 *
 * Token Budget: ZERO: deterministic API calls and DB writes. Alerts are
 * threshold-based, and one condition alerts once a week at most.
 * ═══════════════════════════════════════════════════════════════════════════════
 */

import type { Job } from "bullmq";
import { and, eq, gte } from "drizzle-orm";
import { readLastProductionRelease } from "../../api/clients/improvement-stamps.js";
import { getConfig } from "../../core/config.js";
import { getDb, schema } from "../../core/database/index.js";
import { createModuleLogger } from "../../core/logger.js";
import type { Scheduler } from "../../core/scheduler.js";
import { getNotificationService } from "../../services/notifications.js";
import { resolveAnalyticsScope } from "../behavior-intelligence/analytics-scope.js";
import {
  assessVitals,
  poorVitals,
  type VitalsDevice,
  type VitalsReading,
  type VitalsScope,
  type VitalsSource,
  vitalDisagreements,
} from "./assessment.js";
import { registerDiscoverabilityHandlers } from "./discoverability-job.js";
import { pageUrl, vitalsTarget } from "./vitals-routes.js";
import { cruxRefused, readCrux, readPageSpeedWithField, readRealVisits } from "./vitals-sources.js";

const logger = createModuleLogger("web-vitals");

const HOUR = 3_600_000;
/**
 * The job runs every six hours, and none of the sources changes that fast. An
 * answer younger than this is not bought again, unless a release went live since.
 */
export const REUSE_READING_MS = 20 * HOUR;
/** A condition already seen in this time was already alerted. */
export const ALERT_QUIET_MS = 7 * 24 * HOUR;

type StoredReading = VitalsReading & { readonly measuredAt: Date };

/** The rows of the last week in the shape the assessment reads. */
async function recentReadings(clientId: string, since: Date): Promise<StoredReading[]> {
  const v = schema.webVitals;
  const rows = await getDb()
    .select()
    .from(v)
    .where(and(eq(v.clientId, clientId), gte(v.measuredAt, since)));
  return rows
    .filter((row) => row.scope !== null)
    .map((row) => ({
      source: row.source as VitalsSource,
      scope: row.scope as VitalsScope,
      url: row.url,
      device: (row.device ?? "mobile") as VitalsDevice,
      status: row.status as VitalsReading["status"],
      values: { lcp: row.lcp, inp: row.inp, cls: row.cls, fcp: row.fcp, ttfb: row.ttfb },
      tbt: row.tbt,
      percentile: row.percentile,
      windowStart: row.windowStart,
      windowEnd: row.windowEnd,
      measuredAt: row.measuredAt,
    }));
}

/**
 * The one release a reading is of, or null. A lab run is of the release live when
 * it ran. Field data is of a release only when that release was live for the whole
 * window: a window with an older release in it says nothing about either.
 */
export function releaseOf(
  reading: Pick<VitalsReading, "source" | "windowStart">,
  config: unknown,
  now: Date,
): string | null {
  const release = readLastProductionRelease(config);
  if (!release || release.withdrawn) return null;
  const live = Date.parse(release.readyAt);
  if (live > now.getTime()) return null;
  if (reading.source === "psi") return release.contractId;
  return reading.windowStart !== null && live <= reading.windowStart.getTime()
    ? release.contractId
    : null;
}

async function store(
  clientId: string,
  config: unknown,
  readings: readonly VitalsReading[],
): Promise<void> {
  const now = new Date();
  for (const reading of readings) {
    await getDb()
      .insert(schema.webVitals)
      .values({
        clientId,
        url: reading.url,
        source: reading.source,
        scope: reading.scope,
        device: reading.device,
        status: reading.status,
        statusReason: reading.statusReason ?? null,
        ...reading.values,
        tbt: reading.tbt,
        percentile: reading.percentile,
        samples: reading.samples ?? null,
        windowStart: reading.windowStart,
        windowEnd: reading.windowEnd,
        causes: (reading.causes as Record<string, Record<string, string>> | undefined) ?? null,
        rating: assessVitals(reading.values),
        releaseContractId: reading.status === "measured" ? releaseOf(reading, config, now) : null,
      });
  }
}

const place = (item: { scope: VitalsScope; url: string; device: VitalsDevice }): string =>
  `${item.scope === "origin" ? "whole site" : item.url} (${item.device})`;

/** Alerts for conditions that no reading of the last week already showed. */
async function alertOnNew(
  clientDomain: string,
  before: readonly StoredReading[],
  readings: readonly VitalsReading[],
): Promise<void> {
  const notifications = getNotificationService();
  const measured = readings.filter((r) => r.status === "measured");

  const knownPoor = new Set(poorVitals(before).map((p) => p.key));
  const poor = poorVitals(measured).filter((p) => !knownPoor.has(p.key));
  if (poor.length > 0) {
    await notifications.sendAlert({
      title: `Poor Core Web Vitals: ${clientDomain}`,
      message: poor.map((p) => `${place(p)}: ${p.metric} ${p.value} (${p.source})`).join("\n"),
      // Only visitors' own numbers say that visitors are affected.
      severity: poor.some((p) => p.source !== "psi") ? "critical" : "warning",
      clientDomain,
      module: "web-vitals",
      data: { poor },
    });
  }

  // Judged on the newest reading per source, so a source answered yesterday still counts.
  const newest = new Map<string, VitalsReading>();
  const byAge = [...before].sort((a, b) => a.measuredAt.getTime() - b.measuredAt.getTime());
  const keyOf = (r: VitalsReading) => `${r.source}|${r.scope}|${r.url}|${r.device}`;
  for (const reading of byAge)
    if (reading.status === "measured") newest.set(keyOf(reading), reading);
  const knownSplit = new Set(vitalDisagreements([...newest.values()]).map((d) => d.key));
  for (const reading of measured) newest.set(keyOf(reading), reading);
  const split = vitalDisagreements([...newest.values()]).filter((d) => !knownSplit.has(d.key));
  if (split.length > 0) {
    await notifications.sendAlert({
      title: `Vitals sources disagree: ${clientDomain}`,
      message: split
        .map(
          (d) =>
            `${place(d)}: ${d.metric} is good in ${d.good.source} (${d.good.value}) and poor in ${d.poor.source} (${d.poor.value})`,
        )
        .join("\n"),
      severity: "warning",
      clientDomain,
      module: "web-vitals",
      data: { disagreements: split },
    });
  }
}

async function checkAllSources(job: Job): Promise<void> {
  const { clientId, clientDomain } = job.data;
  if (!clientId) return;

  const [client] = await getDb()
    .select()
    .from(schema.clients)
    .where(eq(schema.clients.id, clientId))
    .limit(1);
  if (!client) {
    logger.warn({ clientId }, "Vitals check skipped: client not found");
    return;
  }

  const target = vitalsTarget(client.domain, client.config);
  const startedAt = Date.now();
  const before = await recentReadings(clientId, new Date(startedAt - ALERT_QUIET_MS));

  const release = readLastProductionRelease(client.config);
  const reuseSince = Math.max(
    startedAt - REUSE_READING_MS,
    release ? Math.min(Date.parse(release.readyAt), startedAt) : 0,
  );
  const fresh = before.filter((r) => r.status !== "failed" && r.measuredAt.getTime() >= reuseSince);
  const answered = (source: VitalsSource, scope: VitalsScope, url: string, device: VitalsDevice) =>
    fresh.some(
      (r) => r.source === source && r.scope === scope && r.url === url && r.device === device,
    );

  const readings: VitalsReading[] = [];
  // Each answer is stored as it comes: a restart half way keeps what was paid for.
  const keep = async (found: readonly VitalsReading[]) => {
    await store(clientId, client.config, found);
    readings.push(...found);
  };

  if (!fresh.some((r) => r.source === "rum")) {
    const scope = await resolveAnalyticsScope(client, getConfig().POSTHOG_PERSONAL_API_KEY);
    if (scope.status === "ok") {
      await keep(await readRealVisits(scope, target.origin, target.declared));
    } else {
      logger.debug({ clientId, reason: scope.reason }, "RUM skipped: not configured");
    }
  }

  const devices = ["mobile", "desktop"] as const;
  const subjects = [
    { scope: "origin", url: target.origin } as const,
    ...target.pages.map((path) => ({ scope: "page", url: pageUrl(target.origin, path) }) as const),
  ];
  // A key that may not use the Chrome UX Report's own API still gets its numbers with PageSpeed's.
  const refused: VitalsReading[] = [];
  const field: VitalsReading[] = [];
  for (const subject of subjects) {
    for (const device of devices) {
      if (answered("crux", subject.scope, subject.url, device)) continue;
      const reading = await readCrux(subject, device);
      if (cruxRefused(reading)) refused.push(reading);
      else await keep([reading]);
    }
  }
  for (const subject of subjects) {
    if (subject.scope !== "page") continue;
    const wanted = devices.filter((d) => !answered("psi", "page", subject.url, d));
    const answers = await Promise.all(
      wanted.map((device) => readPageSpeedWithField(subject.url, target.origin, device)),
    );
    await keep(answers.map(({ lab }) => lab));
    field.push(...answers.flatMap((answer) => answer.field));
  }
  const sameSubject = (a: VitalsReading) => (b: VitalsReading) =>
    a.scope === b.scope && a.url === b.url && a.device === b.device;
  await keep(refused.map((reading) => field.find(sameSubject(reading)) ?? reading));

  await alertOnNew(clientDomain ?? client.domain, before, readings);

  const count = (status: VitalsReading["status"]) =>
    readings.filter((r) => r.status === status).length;
  logger.info(
    {
      clientDomain: client.domain,
      pages: target.pages.length,
      reused: fresh.length,
      measured: count("measured"),
      noData: count("no_data"),
      failed: count("failed"),
    },
    "Vitals check complete",
  );
}

// ─── Register Handlers ───────────────────────────────────────────────────────

export function registerVitalsHandlers(scheduler: Scheduler): void {
  scheduler.registerHandler("vitals:check-all-sources", checkAllSources);
  registerDiscoverabilityHandlers(scheduler);
  logger.info("Web Vitals handlers registered");
}
