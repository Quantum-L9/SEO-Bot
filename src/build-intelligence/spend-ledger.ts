/* L9_META
 * layer: module
 * role: build_intelligence_spend
 * status: active
 *
 * Period-scoped reservations for every build-intelligence provider call
 * (DeepSeek and DataForSEO) and for Perplexity. Ceilings are the daemon's existing budget
 * configuration plus, per build, the ceiling the caller admitted the build
 * with (campaign 10 build economics). DAILY_SPEND_CAP=0 turns paid
 * calls off: every reservation is refused, unpriced ones included. Totals are summed
 * from dated entries on disk, so a week or month rolls over and a restart
 * still sees the open period.
 *
 * A reservation is the upper-bound price of one dispatch, made before it is
 * sent, and every cap is checked on it. After the response, a cost the
 * provider itself reported (DataForSEO's `cost`) is appended as a settlement
 * and the call then counts at that reported cost. A usage-priced settlement
 * (DeepSeek usage × the peak table) counts only when it exceeds the
 * reservation; otherwise the call keeps counting at its reservation. A build
 * whose counted spend has reached its ceiling refuses every further dispatch,
 * and any settled cost above its reservation, or counted spend above the
 * ceiling, is reported as an overshoot finding in the summary.
 */

import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

export interface DirectSpendCeilings {
  monthlyUsd: number;
  weeklyUsd: number;
  globalMonthlyUsd: number;
  dailyUsd?: number;
}

/**
 * `build`: the build's admitted ceiling. `unpriced`: the call has no known
 * price and the build has a ceiling, so it cannot be bounded. `off`: the daily
 * cap is 0, so no paid call is allowed at all.
 */
export type SpendScope = "month" | "week" | "global" | "day" | "build" | "unpriced" | "off";

export type SpendProvider = "deepseek" | "dataforseo" | "perplexity";

/**
 * Spend accounting for one client's run. `reserve` runs before every HTTP
 * call, retries included, and throws to refuse it; `settle` records the
 * provider-reported cost of a call that returned one.
 */
export interface ProviderSpendGate {
  reserve(endpoint: string, estimatedUsd: number | null): Promise<string>;
  settle(reservationId: string, reportedUsd: number): void;
}

interface SpendEntry {
  clientId: string;
  buildId: string;
  usd: number;
  at: string;
  id?: string;
  provider?: SpendProvider;
  operation?: string;
  /** The call had no known price; `usd` is 0 and it was admitted only without a build ceiling. */
  unpriced?: boolean;
}

/** What a dispatched call actually cost, appended after the response. */
interface SpendSettlement {
  entryId: string;
  usd: number;
  /** `provider_reported`: the response's own cost; `usage_priced`: reported usage × price table. */
  basis: "provider_reported" | "usage_priced";
  at: string;
}

interface BuildCeiling {
  clientId: string;
  buildId: string;
  usd: number;
  at: string;
}

interface LedgerFile {
  entries: SpendEntry[];
  settlements: SpendSettlement[];
  buildCeilings: BuildCeiling[];
}

/** Entries, settlements and ceilings older than this are dropped on write; every period fits. */
const RETENTION_MS = 35 * 86_400_000;

const LEDGER_FILE = "spend-ledger.json";

export function defaultSpendLedgerDir(): string {
  return path.join(process.cwd(), ".l9", "build-intelligence");
}

export function clearSpendLedger(dir = defaultSpendLedgerDir()): void {
  try {
    unlinkSync(path.join(dir, LEDGER_FILE));
  } catch {
    // Absent is already clear.
  }
}

function dayKey(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function monthKey(date: Date): string {
  return date.toISOString().slice(0, 7);
}

/** ISO week in UTC, the calendar the ceiling names (weekly, monthly) use. */
export function isoWeekKey(date: Date): string {
  const utc = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const day = utc.getUTCDay() || 7;
  utc.setUTCDate(utc.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(utc.getUTCFullYear(), 0, 1));
  const week = Math.ceil(((utc.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7);
  return `${utc.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
}

function activeDailyCap(dailyUsd: number | undefined): number | undefined {
  if (dailyUsd === undefined || !Number.isFinite(dailyUsd)) return undefined;
  return dailyUsd;
}

function isSettlement(value: unknown): value is SpendSettlement {
  if (!value || typeof value !== "object") return false;
  const s = value as SpendSettlement;
  return (
    typeof s.entryId === "string" &&
    typeof s.usd === "number" &&
    Number.isFinite(s.usd) &&
    s.usd >= 0 &&
    (s.basis === "provider_reported" || s.basis === "usage_priced") &&
    typeof s.at === "string"
  );
}

function isCeiling(value: unknown): value is BuildCeiling {
  if (!value || typeof value !== "object") return false;
  const c = value as BuildCeiling;
  return (
    typeof c.clientId === "string" &&
    typeof c.buildId === "string" &&
    typeof c.usd === "number" &&
    Number.isFinite(c.usd) &&
    c.usd >= 0 &&
    typeof c.at === "string"
  );
}

function isEntry(value: unknown): value is SpendEntry {
  if (!value || typeof value !== "object") return false;
  const entry = value as SpendEntry;
  return (
    typeof entry.clientId === "string" &&
    typeof entry.buildId === "string" &&
    typeof entry.usd === "number" &&
    Number.isFinite(entry.usd) &&
    entry.usd >= 0 &&
    typeof entry.at === "string" &&
    !Number.isNaN(new Date(entry.at).getTime())
  );
}

function optionalList<T>(value: unknown, guard: (v: unknown) => v is T): T[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every(guard)) {
    throw new Error("Direct spend ledger is unreadable");
  }
  return value;
}

function readLedger(file: string): LedgerFile {
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { entries: [], settlements: [], buildCeilings: [] };
    throw new Error("Direct spend ledger is unreadable");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    throw new Error("Direct spend ledger is unreadable");
  }
  const record = parsed as Record<string, unknown>;
  const entries = record.entries;
  if (!Array.isArray(entries) || !entries.every(isEntry)) {
    throw new Error("Direct spend ledger is unreadable");
  }
  return {
    entries,
    settlements: optionalList(record.settlements, isSettlement),
    buildCeilings: optionalList(record.buildCeilings, isCeiling),
  };
}

function writeLedger(dir: string, ledger: LedgerFile, now: Date): void {
  const cutoff = now.getTime() - RETENTION_MS;
  const fresh = (at: string) => new Date(at).getTime() >= cutoff;
  const entries = ledger.entries.filter((entry) => fresh(entry.at));
  const kept = new Set(entries.map((entry) => entry.id).filter(Boolean));
  const pruned: LedgerFile = {
    entries,
    settlements: ledger.settlements.filter((s) => kept.has(s.entryId)),
    buildCeilings: ledger.buildCeilings.filter((c) => fresh(c.at)),
  };
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, LEDGER_FILE);
  const tmp = path.join(dir, `.${LEDGER_FILE}.${process.pid}.tmp`);
  writeFileSync(tmp, JSON.stringify(pruned));
  renameSync(tmp, file);
}

const sameBuild =
  (clientId: string, buildId: string) => (x: { clientId: string; buildId: string }) =>
    x.clientId === clientId && x.buildId === buildId;

/** The latest ceiling the build was admitted with, if any. */
function ceilingOf(ledger: LedgerFile, clientId: string, buildId: string): number | undefined {
  if (!buildId) return undefined;
  const matches = sameBuild(clientId, buildId);
  for (let i = ledger.buildCeilings.length - 1; i >= 0; i -= 1) {
    const ceiling = ledger.buildCeilings[i];
    if (ceiling && matches(ceiling)) return ceiling.usd;
  }
  return undefined;
}

interface PeriodTotals {
  monthly: number;
  weekly: number;
  global: number;
  daily: number;
}

/** The latest settlement of each entry, by entry id. */
function settlementsById(ledger: LedgerFile): Map<string, SpendSettlement> {
  return new Map(ledger.settlements.map((s) => [s.entryId, s]));
}

/**
 * What one entry counts toward the caps: its provider-reported cost once
 * settled; a usage-priced cost only when it exceeds the reservation; else the
 * reservation.
 */
function countedUsd(entry: SpendEntry, settled: ReadonlyMap<string, SpendSettlement>): number {
  const settlement = entry.id ? settled.get(entry.id) : undefined;
  if (!settlement) return entry.usd;
  if (settlement.basis === "provider_reported") return settlement.usd;
  return Math.max(entry.usd, settlement.usd);
}

function addToPeriod(
  totals: PeriodTotals,
  entry: SpendEntry,
  usd: number,
  siteIds: ReadonlySet<string>,
  period: { month: string; week: string; day: string },
): void {
  const at = new Date(entry.at);
  if (monthKey(at) === period.month) {
    totals.global += usd;
    if (siteIds.has(entry.clientId)) totals.monthly += usd;
  }
  if (!siteIds.has(entry.clientId)) return;
  if (isoWeekKey(at) === period.week) totals.weekly += usd;
  if (dayKey(at) === period.day) totals.daily += usd;
}

function refusedScope(
  totals: PeriodTotals,
  next: number,
  ceilings: DirectSpendCeilings,
  build: { spent: number; ceiling: number | undefined },
): SpendScope | undefined {
  if (build.ceiling !== undefined) {
    // Reached (not only exceeded): once counted spend is at the ceiling, nothing more is sent.
    if (build.spent >= build.ceiling - 1e-12) return "build";
    if (build.spent + next > build.ceiling + 1e-12) return "build";
  }
  if (totals.monthly + next > ceilings.monthlyUsd + 1e-12) return "month";
  if (totals.weekly + next > ceilings.weeklyUsd + 1e-12) return "week";
  if (totals.global + next > ceilings.globalMonthlyUsd + 1e-12) return "global";
  const dailyCap = activeDailyCap(ceilings.dailyUsd);
  if (dailyCap !== undefined && totals.daily + next > dailyCap + 1e-12) return "day";
  return undefined;
}

export interface ReservationInput {
  dir: string;
  clientId: string;
  /** Every id this site's spend is recorded under (site-spend-ids.ts); `clientId` always counts. */
  siteIds?: readonly string[];
  buildId: string;
  /** Upper-bound price of this one dispatch; null when the price is unknown. */
  usd: number | null;
  ceilings: DirectSpendCeilings;
  now: Date;
  provider?: SpendProvider;
  operation?: string;
}

/**
 * Admit and persist one reservation. Returns the ceiling that refused it, or
 * the durable entry's id. Refusal writes nothing. An unknown price is refused
 * when the build has a ceiling, and otherwise admitted at 0 and marked unpriced.
 */
export function reserveDirectSpendEntry(
  input: ReservationInput,
): { refused: SpendScope } | { entryId: string } {
  const dailyCap = activeDailyCap(input.ceilings.dailyUsd);
  if (dailyCap !== undefined && dailyCap <= 0) return { refused: "off" };
  const ledger = readLedger(path.join(input.dir, LEDGER_FILE));
  const ceiling = ceilingOf(ledger, input.clientId, input.buildId);
  if (input.usd === null && ceiling !== undefined) return { refused: "unpriced" };
  const usd = input.usd ?? 0;
  const period = {
    month: monthKey(input.now),
    week: isoWeekKey(input.now),
    day: dayKey(input.now),
  };
  const reported = settlementsById(ledger);
  const siteIds = new Set([input.clientId, ...(input.siteIds ?? [])]);
  const totals: PeriodTotals = { monthly: 0, weekly: 0, global: 0, daily: 0 };
  for (const entry of ledger.entries) {
    addToPeriod(totals, entry, countedUsd(entry, reported), siteIds, period);
  }
  const spent = input.buildId
    ? ledger.entries
        .filter(sameBuild(input.clientId, input.buildId))
        .reduce((t, e) => t + countedUsd(e, reported), 0)
    : 0;
  const scope = refusedScope(totals, usd, input.ceilings, { spent, ceiling });
  if (scope) return { refused: scope };
  const entryId = randomUUID();
  ledger.entries.push({
    clientId: input.clientId,
    buildId: input.buildId,
    usd,
    at: input.now.toISOString(),
    id: entryId,
    ...(input.provider ? { provider: input.provider } : {}),
    ...(input.operation ? { operation: input.operation } : {}),
    ...(input.usd === null ? { unpriced: true } : {}),
  });
  writeLedger(input.dir, ledger, input.now);
  return { entryId };
}

/**
 * Admit and persist one reservation. Returns the ceiling that refused it, or
 * undefined after the entry is durable. Refusal writes nothing.
 */
export function reserveDirectSpend(input: ReservationInput): SpendScope | undefined {
  const result = reserveDirectSpendEntry(input);
  return "refused" in result ? result.refused : undefined;
}

/**
 * Record the ceiling a build was admitted with. The latest value for a
 * (client, build) is the one enforced; it never rewrites past reservations.
 */
export function setBuildCeiling(input: {
  dir: string;
  clientId: string;
  buildId: string;
  usd: number;
  now: Date;
}): void {
  if (!input.buildId) throw new Error("a build ceiling needs a build id");
  if (!Number.isFinite(input.usd) || input.usd < 0) {
    throw new Error("a build ceiling is a non-negative USD amount");
  }
  const ledger = readLedger(path.join(input.dir, LEDGER_FILE));
  if (ceilingOf(ledger, input.clientId, input.buildId) === input.usd) return;
  ledger.buildCeilings.push({
    clientId: input.clientId,
    buildId: input.buildId,
    usd: input.usd,
    at: input.now.toISOString(),
  });
  writeLedger(input.dir, ledger, input.now);
}

/** Append what a dispatched call actually cost. Never changes what the caps enforce. */
export function settleDirectSpend(input: {
  dir: string;
  entryId: string;
  usd: number;
  basis: SpendSettlement["basis"];
  now: Date;
}): void {
  if (!Number.isFinite(input.usd) || input.usd < 0) return;
  const ledger = readLedger(path.join(input.dir, LEDGER_FILE));
  if (!ledger.entries.some((entry) => entry.id === input.entryId)) return;
  ledger.settlements.push({
    entryId: input.entryId,
    usd: input.usd,
    basis: input.basis,
    at: input.now.toISOString(),
  });
  writeLedger(input.dir, ledger, input.now);
}

/** The refusal message for a scope, naming the ceiling that refused the dispatch. */
export function spendRefusalMessage(scope: SpendScope, clientId: string, buildId: string): string {
  switch (scope) {
    case "build":
      return `Budget exhausted for ${clientId}: the build ceiling for ${buildId} is reached or this reservation would exceed it; not dispatched`;
    case "unpriced":
      return `Budget exhausted for ${clientId}: the call has no known price and build ${buildId} has a ceiling; not dispatched`;
    case "month":
      return `Budget exhausted for ${clientId}: reservation exceeds DEFAULT_CLIENT_MONTHLY_BUDGET; not dispatched`;
    case "week":
      return `Budget exhausted for ${clientId}: reservation exceeds DEFAULT_CLIENT_WEEKLY_CEILING; not dispatched`;
    case "global":
      return "Budget exhausted: reservation exceeds GLOBAL_MONTHLY_HARD_CEILING; not dispatched";
    case "off":
      return "Paid provider calls are off (DAILY_SPEND_CAP=0): builds and paid jobs are refused until it is changed; not dispatched";
    case "day":
      return "Budget exhausted: reservation exceeds DAILY_SPEND_CAP; not dispatched";
  }
}

export interface SpendTotals {
  dayUsd: number;
  monthUsd: number;
}

/** What every paid call of all clients counts in the current UTC day and month. */
export function countedSpend(dir: string, now: Date): SpendTotals {
  const ledger = readLedger(path.join(dir, LEDGER_FILE));
  const settled = settlementsById(ledger);
  const total = (inPeriod: (at: Date) => boolean) =>
    ledger.entries
      .filter((entry) => inPeriod(new Date(entry.at)))
      .reduce((sum, entry) => sum + countedUsd(entry, settled), 0);
  return {
    dayUsd: total((at) => dayKey(at) === dayKey(now)),
    monthUsd: total((at) => monthKey(at) === monthKey(now)),
  };
}

export const BUILD_SPEND_SUMMARY_SCHEMA = "l9.build-spend-summary/v1" as const;

export interface ProviderSpend {
  calls: number;
  reserved_usd: number;
  /** Sum of settled calls only; `calls - settled_calls` were not settled. */
  actual_usd: number;
  settled_calls: number;
}

/** A cost that went past what was admitted; reported, never hidden. */
export type SpendOvershoot =
  | {
      kind: "call_above_reservation";
      entry_id: string;
      provider: string;
      operation: string | null;
      reserved_usd: number;
      actual_usd: number;
      basis: SpendSettlement["basis"];
    }
  | { kind: "build_above_ceiling"; ceiling_usd: number; counted_usd: number };

export interface BuildSpendSummary {
  schema: typeof BUILD_SPEND_SUMMARY_SCHEMA;
  client_id: string;
  build_id: string;
  ceiling_usd: number | null;
  /** Upper-bound reservations made before each dispatch: what the ceiling enforces. */
  reserved_usd: number;
  /** Provider-reported (DataForSEO) or usage-priced (DeepSeek) cost of settled calls. */
  actual_usd: number;
  calls: number;
  unpriced_calls: number;
  by_provider: Record<string, ProviderSpend>;
  /** What the build ceiling is enforced on: reservations, replaced by reconciled costs. */
  counted_usd: number;
  /** True once counted spend has reached the ceiling: every further dispatch is refused. */
  exhausted: boolean;
  overshoots: SpendOvershoot[];
}

const round = (usd: number) => Math.round(usd * 1e6) / 1e6;

/** Per-build spend from the same ledger the caps are enforced on. */
export function buildSpendSummary(input: {
  dir: string;
  clientId: string;
  buildId: string;
}): BuildSpendSummary {
  const ledger = readLedger(path.join(input.dir, LEDGER_FILE));
  const entries = ledger.entries.filter(sameBuild(input.clientId, input.buildId));
  const settlements = settlementsById(ledger);
  const byProvider: Record<string, ProviderSpend> = {};
  const overshoots: SpendOvershoot[] = [];
  let reserved = 0;
  let actual = 0;
  let counted = 0;
  for (const entry of entries) {
    counted += countedUsd(entry, settlements);
    const settlement = entry.id ? settlements.get(entry.id) : undefined;
    if (entry.id && settlement && settlement.usd > entry.usd + 1e-12) {
      overshoots.push({
        kind: "call_above_reservation",
        entry_id: entry.id,
        provider: entry.provider ?? "deepseek",
        operation: entry.operation ?? null,
        reserved_usd: round(entry.usd),
        actual_usd: round(settlement.usd),
        basis: settlement.basis,
      });
    }
    const key = entry.provider ?? "deepseek";
    const bucket = byProvider[key] ?? {
      calls: 0,
      reserved_usd: 0,
      actual_usd: 0,
      settled_calls: 0,
    };
    bucket.calls += 1;
    bucket.reserved_usd = round(bucket.reserved_usd + entry.usd);
    reserved += entry.usd;
    const cost = settlement?.usd;
    if (cost !== undefined) {
      bucket.actual_usd = round(bucket.actual_usd + cost);
      bucket.settled_calls += 1;
      actual += cost;
    }
    byProvider[key] = bucket;
  }
  const ceiling = ceilingOf(ledger, input.clientId, input.buildId);
  if (ceiling !== undefined && counted > ceiling + 1e-12) {
    overshoots.push({
      kind: "build_above_ceiling",
      ceiling_usd: ceiling,
      counted_usd: round(counted),
    });
  }
  return {
    schema: BUILD_SPEND_SUMMARY_SCHEMA,
    client_id: input.clientId,
    build_id: input.buildId,
    ceiling_usd: ceiling ?? null,
    reserved_usd: round(reserved),
    actual_usd: round(actual),
    calls: entries.length,
    unpriced_calls: entries.filter((entry) => entry.unpriced).length,
    by_provider: byProvider,
    counted_usd: round(counted),
    exhausted: ceiling !== undefined && counted >= ceiling - 1e-12,
    overshoots,
  };
}
