/* L9_META
 * layer: core
 * role: seo_bot_engine
 * status: active
 */

/**
 * ═══════════════════════════════════════════════════════════════════════════════
 * L9 SEO Bot - Database Schema Extensions (v1.3)
 *
 * New tables for:
 * - Action log with execution policy tracking
 * - Approval queue with multiple-choice options
 * - Behavior insight recommendations
 * ═══════════════════════════════════════════════════════════════════════════════
 */

import {
  bigint,
  bigserial,
  boolean,
  date,
  doublePrecision,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  real,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";
import { clients } from "./schema.js";

// ─── Action Log (Execution Policy) ─────────────────────────────────────────────

export const actionLog = pgTable(
  "action_log",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    clientId: uuid("client_id")
      .notNull()
      .references(() => clients.id),
    module: varchar("module", { length: 50 }).notNull(),
    action: varchar("action", { length: 100 }).notNull(),
    description: text("description").notNull(),
    rationale: text("rationale").notNull(),
    triggeredBy: text("triggered_by").notNull(),
    riskLevel: varchar("risk_level", { length: 20 }).notNull(),
    reversible: boolean("reversible").notNull(),
    status: varchar("status", { length: 30 }).notNull().default("pending_approval"),
    // For multiple-choice approvals
    options: jsonb("options"), // JSON array of ActionOption[]
    aiRecommendation: text("ai_recommendation"),
    aiConfidence: real("ai_confidence"),
    // Approval tracking
    approvedBy: varchar("approved_by", { length: 255 }),
    approvedAt: timestamp("approved_at"),
    selectedOption: varchar("selected_option", { length: 50 }),
    rejectionReason: text("rejection_reason"),
    // Execution tracking
    executedAt: timestamp("executed_at"),
    executionResult: text("execution_result"),
    estimatedImpact: varchar("estimated_impact", { length: 20 }),
    resolvedAt: timestamp("resolved_at"), // when an action was approved/rejected
    metadata: jsonb("metadata").default({}),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    expiresAt: timestamp("expires_at"), // auto-expire pending approvals after 7 days
  },
  (table) => ({
    clientStatusIdx: index("idx_action_log_client_status").on(table.clientId, table.status),
    createdAtIdx: index("idx_action_log_created").on(table.createdAt),
  }),
);

// ─── Behavior Recommendations ───────────────────────────────────────────────────

export const behaviorRecommendations = pgTable(
  "behavior_recommendations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    clientId: uuid("client_id")
      .notNull()
      .references(() => clients.id),
    insight: text("insight").notNull(),
    severity: varchar("severity", { length: 20 }).notNull(), // info, warning, critical
    pagePath: varchar("page_path", { length: 500 }),
    metric: varchar("metric", { length: 50 }), // bounce_rate, time_on_page, scroll_depth, etc.
    currentValue: real("current_value"),
    benchmarkValue: real("benchmark_value"),
    // Multiple choice options
    options: jsonb("options").notNull(), // Array of { id, label, description, risk, recommended, confidence }
    aiRecommendedOption: varchar("ai_recommended_option", { length: 50 }),
    aiRationale: text("ai_rationale"),
    // Resolution
    selectedOption: varchar("selected_option", { length: 50 }),
    resolvedBy: varchar("resolved_by", { length: 50 }), // 'auto' | 'operator'
    resolvedAt: timestamp("resolved_at"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    weekOf: varchar("week_of", { length: 10 }).notNull(), // YYYY-WW format
  },
  (table) => ({
    clientWeekIdx: index("idx_behavior_rec_client_week").on(table.clientId, table.weekOf),
  }),
);

// ─── Autonomy Runtime Controls (ADR-0008) ───────────────────────────────────────

export const agentJobs = pgTable(
  "agent_jobs",
  {
    jobId: uuid("job_id").primaryKey().defaultRandom(),
    repo: varchar("repo", { length: 100 }).notNull().default("seo-bot"),
    clientId: varchar("client_id", { length: 255 }),
    triggerType: varchar("trigger_type", { length: 50 }).notNull(),
    triggerPayload: jsonb("trigger_payload"),
    status: varchar("status", { length: 20 }).notNull().default("queued"),
    assignedWorker: varchar("assigned_worker", { length: 100 }),
    attemptCount: integer("attempt_count").notNull().default(0),
    maxAttempts: integer("max_attempts").notNull().default(3),
    costUsd: numeric("cost_usd", { precision: 10, scale: 6 }).notNull().default("0"),
    costCapUsd: numeric("cost_cap_usd", { precision: 10, scale: 6 }).notNull().default("2.00"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    startedAt: timestamp("started_at"),
    completedAt: timestamp("completed_at"),
    errorMessage: text("error_message"),
    resultArtifact: jsonb("result_artifact"),
    idempotencyKey: varchar("idempotency_key", { length: 255 }).unique(),
  },
  (table) => ({
    statusCreatedIdx: index("idx_seo_agent_jobs_status_created").on(table.status, table.createdAt),
    clientIdIdx: index("idx_seo_agent_jobs_client_id").on(table.clientId, table.createdAt),
  }),
);

export const budgetViolations = pgTable("budget_violations", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  jobId: uuid("job_id")
    .notNull()
    .references(() => agentJobs.jobId),
  repo: varchar("repo", { length: 100 }).notNull().default("seo-bot"),
  clientId: varchar("client_id", { length: 255 }),
  costUsd: numeric("cost_usd", { precision: 10, scale: 6 }).notNull(),
  costCapUsd: numeric("cost_cap_usd", { precision: 10, scale: 6 }).notNull(),
  overageUsd: numeric("overage_usd", { precision: 10, scale: 6 }).notNull(),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

export const compensationLog = pgTable("compensation_log", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  jobId: uuid("job_id"),
  clientId: varchar("client_id", { length: 255 }),
  stepId: varchar("step_id", { length: 255 }).notNull(),
  actionType: varchar("action_type", { length: 100 }).notNull(),
  status: varchar("status", { length: 20 }).notNull(),
  errorMessage: text("error_message"),
  compensatedAt: timestamp("compensated_at").notNull().defaultNow(),
});

// ─── Build-Intelligence Artifacts (l9.website-intelligence seam) ─────────────────
// Single content-addressed store for the three sealed build-time artifacts
// (CompetitiveLandscape, SEOContentBlueprint, StructuredContentPackage). The
// artifact_id is `${artifact_type}:${payload_digest}` and is globally unique;
// re-sealing identical content is idempotent, and an artifact is NEVER
// overwritten with a different digest (fail-closed lineage).

export const buildIntelligenceArtifacts = pgTable(
  "build_intelligence_artifacts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    clientId: varchar("client_id", { length: 255 }).notNull(),
    buildId: varchar("build_id", { length: 255 }).notNull(),
    artifactType: varchar("artifact_type", { length: 64 }).notNull(),
    artifactId: varchar("artifact_id", { length: 128 }).notNull().unique(),
    payloadDigest: varchar("payload_digest", { length: 128 }).notNull(),
    payload: jsonb("payload").notNull(),
    producedAt: timestamp("produced_at").notNull(),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (table) => ({
    clientBuildIdx: index("idx_build_intel_client_build").on(table.clientId, table.buildId),
    typeIdx: index("idx_build_intel_type").on(table.artifactType),
  }),
);

// ─── Search Submission Receipts (campaign 10, ADR-0020) ────────────────────────
// Append-only: one row per search-engine call (live, dry run, skipped or failed).
// Nothing in the codebase updates or deletes a row; deduplication reads the
// latest live `submitted` row per (client, engine, url).

export const searchSubmissionReceipts = pgTable(
  "search_submission_receipts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    clientId: uuid("client_id")
      .notNull()
      .references(() => clients.id),
    engine: varchar("engine", { length: 40 }).notNull(),
    outcome: varchar("outcome", { length: 20 }).notNull(),
    dryRun: boolean("dry_run").notNull(),
    // [{ url, signature }] actually sent (or planned, in a dry run)
    urls: jsonb("urls").notNull(),
    responseStatus: integer("response_status"),
    error: text("error"),
    // { contractVersion, checkedAt, reportStatus }
    verification: jsonb("verification").notNull(),
    createdAt: timestamp("created_at").notNull(),
  },
  (table) => ({
    clientEngineCreatedIdx: index("idx_search_submission_receipts_client_engine_created").on(
      table.clientId,
      table.engine,
      table.createdAt,
    ),
  }),
);

// ─── Search measurement (Search Console performance, referring domains) ────────

/**
 * Finalized Google Search Console performance, one row per client, property,
 * day, dimension and key. `date` is Google's reporting day (Pacific Time). A
 * `total` row (empty key) carries the property's own total for the day and is
 * written last, so its presence means the day's pages and queries are stored.
 */
export const searchConsoleDaily = pgTable(
  "search_console_daily",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    clientId: uuid("client_id")
      .notNull()
      .references(() => clients.id),
    property: varchar("property", { length: 500 }).notNull(),
    date: date("date", { mode: "string" }).notNull(),
    dimension: varchar("dimension", { length: 10 }).notNull(), // total | page | query
    key: text("key").notNull(),
    // sha256 of `key`: a page URL or a query can exceed what a btree entry holds
    keyHash: varchar("key_hash", { length: 64 }).notNull(),
    clicks: integer("clicks").notNull(),
    impressions: integer("impressions").notNull(),
    ctr: doublePrecision("ctr").notNull(), // 0–1
    position: doublePrecision("position").notNull(),
    fetchedAt: timestamp("fetched_at").notNull(),
  },
  (table) => ({
    clientDayKeyIdx: uniqueIndex("uq_search_console_daily_client_day_key").on(
      table.clientId,
      table.property,
      table.date,
      table.dimension,
      table.keyHash,
    ),
  }),
);

/** One DataForSEO backlinks summary per client, target and day: change over time. */
export const referringDomainSnapshots = pgTable(
  "referring_domain_snapshots",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    clientId: uuid("client_id")
      .notNull()
      .references(() => clients.id),
    target: varchar("target", { length: 255 }).notNull(),
    snapshotDate: date("snapshot_date", { mode: "string" }).notNull(), // UTC day
    referringDomains: integer("referring_domains").notNull(),
    backlinks: integer("backlinks"), // null = the provider reported none it could count
    domainRank: integer("domain_rank"),
    observedAt: timestamp("observed_at").notNull(),
  },
  (table) => ({
    clientTargetDayIdx: uniqueIndex("uq_referring_domain_snapshots_client_target_day").on(
      table.clientId,
      table.target,
      table.snapshotDate,
    ),
  }),
);

/**
 * Paid-advertising results that Advertising-Bot passed on (ADR-0029). The key is the
 * signal's own id, which its tenant, destination and observation decide, so the same
 * signal can be stored once only, whichever client its tenant is bound to later.
 */
export const paidPerformanceSignals = pgTable(
  "paid_performance_signals",
  {
    signalId: varchar("signal_id", { length: 71 }).primaryKey(), // sha256:<hex>
    clientId: uuid("client_id")
      .notNull()
      .references(() => clients.id),
    tenantRef: varchar("tenant_ref", { length: 255 }).notNull(),
    observationRef: varchar("observation_ref", { length: 255 }).notNull(),
    operationId: varchar("operation_id", { length: 255 }).notNull(),
    topicRef: varchar("topic_ref", { length: 255 }).notNull(),
    clicks: bigint("clicks", { mode: "number" }).notNull(),
    conversions: bigint("conversions", { mode: "number" }).notNull(),
    conversionEvidence: varchar("conversion_evidence", { length: 20 }).notNull(),
    windowStart: timestamp("window_start").notNull(),
    windowEnd: timestamp("window_end").notNull(),
    emittedAt: timestamp("emitted_at").notNull(),
    expiresAt: timestamp("expires_at").notNull(),
    /** sha256 of the whole signal: tells a repeat from another signal under its id. */
    payloadDigest: varchar("payload_digest", { length: 64 }).notNull(),
    receivedAt: timestamp("received_at").notNull(),
  },
  (table) => ({
    clientWindowIdx: index("idx_paid_performance_signals_client_window").on(
      table.clientId,
      table.windowEnd,
    ),
  }),
);

/**
 * The consent of a Google user to read one client's Search Console (ADR-0030). The token is
 * sealed for this client; the key is not in the database.
 */
export const searchConsoleGrants = pgTable("search_console_grants", {
  clientId: uuid("client_id")
    .primaryKey()
    .references(() => clients.id),
  sealedRefreshToken: text("sealed_refresh_token").notNull(),
  grantedAt: timestamp("granted_at").notNull(),
  /** When a run last read data with it. */
  workedAt: timestamp("worked_at"),
  /** Since when it does not work; null while it does. */
  refusedAt: timestamp("refused_at"),
  alertedAt: timestamp("alerted_at"),
});
