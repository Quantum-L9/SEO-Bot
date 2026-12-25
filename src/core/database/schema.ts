/* L9_META
 * layer: module
 * role: seo_bot_engine
 * status: active
 */

/**
 * ═══════════════════════════════════════════════════════════════════════════════
 * L9 SEO Bot - Database Schema (Drizzle ORM)
 * Multi-tenant schema supporting all five modules.
 * ═══════════════════════════════════════════════════════════════════════════════
 */

import {
  boolean,
  date,
  index,
  integer,
  jsonb,
  pgTable,
  real,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";
import type { LocalListing, LocalOutcome, LocalSurface } from "../../services/local-results.js";

// ─── Clients (Tenants) ──────────────────────────────────────────────────────

export const clients = pgTable("clients", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: varchar("name", { length: 255 }).notNull(),
  domain: varchar("domain", { length: 255 }).notNull().unique(),
  posthogProjectId: varchar("posthog_project_id", { length: 100 }),
  posthogApiKey: varchar("posthog_api_key", { length: 255 }),
  industry: varchar("industry", { length: 100 }).notNull(),
  city: varchar("city", { length: 100 }),
  state: varchar("state", { length: 2 }),
  country: varchar("country", { length: 2 }).default("US"),
  config: jsonb("config").notNull().default({}),
  active: boolean("active").notNull().default(true),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

// ─── SERP Rankings ───────────────────────────────────────────────────────────

export const serpRankings = pgTable(
  "serp_rankings",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    clientId: uuid("client_id")
      .notNull()
      .references(() => clients.id),
    keyword: varchar("keyword", { length: 500 }).notNull(),
    position: integer("position"),
    previousPosition: integer("previous_position"),
    url: text("url"),
    serpFeatures: jsonb("serp_features").default([]),
    device: varchar("device", { length: 10 }).default("desktop"),
    // The search market this position was read in (ADR-0023). Null on a row older
    // than migration 0009, which is United States, English, desktop.
    marketKey: varchar("market_key", { length: 320 }),
    locationName: varchar("location_name", { length: 255 }),
    languageName: varchar("language_name", { length: 50 }),
    /** Whether it was the client's primary market when it was checked. */
    primaryMarket: boolean("primary_market"),
    checkedAt: timestamp("checked_at").notNull().defaultNow(),
  },
  (table) => ({
    clientKeywordIdx: index("idx_serp_client_keyword").on(table.clientId, table.keyword),
    checkedAtIdx: index("idx_serp_checked_at").on(table.checkedAt),
  }),
);

// ─── Local Visibility ────────────────────────────────────────────────────────
// The local pack and Google Maps, apart from organic rankings (ADR-0026). The
// allowed values and "only a ranking has a position" are CHECKs in migration 0010.

export const localVisibility = pgTable(
  "local_visibility",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    clientId: uuid("client_id")
      .notNull()
      .references(() => clients.id),
    keyword: varchar("keyword", { length: 500 }).notNull(),
    surface: varchar("surface", { length: 20 }).$type<LocalSurface>().notNull(),
    marketKey: varchar("market_key", { length: 320 }).notNull(),
    locationName: varchar("location_name", { length: 255 }).notNull(),
    languageName: varchar("language_name", { length: 50 }).notNull(),
    device: varchar("device", { length: 10 }).notNull(),
    primaryMarket: boolean("primary_market").notNull(),
    outcome: varchar("outcome", { length: 20 }).$type<LocalOutcome>().notNull(),
    position: integer("position"),
    matchedListing: jsonb("matched_listing").$type<LocalListing | null>(),
    listings: jsonb("listings").$type<LocalListing[]>().notNull().default([]),
    checkedAt: timestamp("checked_at").notNull().defaultNow(),
  },
  (table) => ({
    latestIdx: index("idx_local_visibility_latest").on(
      table.clientId,
      table.surface,
      table.keyword,
      table.marketKey,
      table.checkedAt,
    ),
  }),
);

// ─── Competitor Snapshots ────────────────────────────────────────────────────

export const competitorSnapshots = pgTable("competitor_snapshots", {
  id: uuid("id").primaryKey().defaultRandom(),
  clientId: uuid("client_id")
    .notNull()
    .references(() => clients.id),
  competitorDomain: varchar("competitor_domain", { length: 255 }).notNull(),
  keyword: varchar("keyword", { length: 500 }).notNull(),
  position: integer("position"),
  url: text("url"),
  title: text("title"),
  snippet: text("snippet"),
  marketKey: varchar("market_key", { length: 320 }),
  locationName: varchar("location_name", { length: 255 }),
  checkedAt: timestamp("checked_at").notNull().defaultNow(),
});

// ─── Gap Analyses ────────────────────────────────────────────────────────────

export const gapAnalyses = pgTable("gap_analyses", {
  id: uuid("id").primaryKey().defaultRandom(),
  clientId: uuid("client_id")
    .notNull()
    .references(() => clients.id),
  keyword: varchar("keyword", { length: 500 }).notNull(),
  clientUrl: text("client_url"),
  competitorUrl: text("competitor_url"),
  gaps: jsonb("gaps").notNull().default([]),
  surpassPlan: jsonb("surpass_plan").notNull().default([]),
  status: varchar("status", { length: 50 }).default("pending"),
  marketKey: varchar("market_key", { length: 320 }),
  locationName: varchar("location_name", { length: 255 }),
  generatedAt: timestamp("generated_at").notNull().defaultNow(),
});

// ─── Web Vitals ──────────────────────────────────────────────────────────────

export const webVitals = pgTable(
  "web_vitals",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    clientId: uuid("client_id")
      .notNull()
      .references(() => clients.id),
    url: text("url").notNull(),
    source: varchar("source", { length: 20 }).notNull(),
    lcp: real("lcp"),
    inp: real("inp"),
    cls: real("cls"),
    fcp: real("fcp"),
    ttfb: real("ttfb"),
    rating: varchar("rating", { length: 20 }),
    device: varchar("device", { length: 10 }).default("mobile"),
    measuredAt: timestamp("measured_at").notNull().defaultNow(),
    // Migration 0011. What the reading is of and over (modules/web-vitals/assessment.ts).
    /** `measured`, `no_data` or `failed`. Only a measured row carries a value. */
    status: varchar("status", { length: 20 }).notNull().default("measured"),
    statusReason: varchar("status_reason", { length: 60 }),
    /** `page` or `origin`. Null on a row from before 0011 whose scope is unknown. */
    scope: varchar("scope", { length: 10 }),
    /** 75 for field data; null for a lab run. */
    percentile: integer("percentile"),
    /** Total Blocking Time in ms, lab only. Never an INP. */
    tbt: real("tbt"),
    /** Page loads behind each metric: `{ "lcp": 41, ... }`. */
    samples: jsonb("samples").$type<Record<string, number>>(),
    windowStart: timestamp("window_start"),
    windowEnd: timestamp("window_end"),
    /** The slowest element or file per metric, as visitors' browsers named it. */
    causes: jsonb("causes").$type<Record<string, Record<string, string>>>(),
    /** The release live for the whole window. Null when it spans several or none is known. */
    releaseContractId: text("release_contract_id"),
  },
  (table) => ({
    clientUrlIdx: index("idx_vitals_client_url").on(table.clientId, table.url),
  }),
);

// ─── AEO Citations ──────────────────────────────────────────────────────────

export const aeoCitations = pgTable("aeo_citations", {
  id: uuid("id").primaryKey().defaultRandom(),
  clientId: uuid("client_id")
    .notNull()
    .references(() => clients.id),
  query: text("query").notNull(),
  platform: varchar("platform", { length: 50 }).notNull(),
  cited: boolean("cited").notNull().default(false),
  citedUrl: text("cited_url"),
  competitorCited: varchar("competitor_cited", { length: 255 }),
  checkedAt: timestamp("checked_at").notNull().defaultNow(),
});

// ─── FAQ Optimizations ───────────────────────────────────────────────────────

export const faqOptimizations = pgTable("faq_optimizations", {
  id: uuid("id").primaryKey().defaultRandom(),
  clientId: uuid("client_id")
    .notNull()
    .references(() => clients.id),
  pageUrl: text("page_url").notNull(),
  questions: jsonb("questions").notNull().default([]),
  schemaInjected: boolean("schema_injected").default(false),
  lastUpdated: timestamp("last_updated").notNull().defaultNow(),
});

// ─── Link Prospects ──────────────────────────────────────────────────────────

export const linkProspects = pgTable(
  "link_prospects",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    clientId: uuid("client_id")
      .notNull()
      .references(() => clients.id),
    // The page of the OTHER site. The client's page is `targetPage`.
    targetUrl: text("target_url").notNull(),
    // The other site, normalized (`bareHost`). Null on rows from before migration 0013,
    // which nobody compared with the links the client already has.
    referringDomain: varchar("referring_domain", { length: 255 }),
    // The client's page the prospect fits, as a path. Null when no page fits yet.
    targetPage: text("target_page"),
    // Why the row has its status (`ProspectQualification`).
    qualification: jsonb("qualification"),
    contactEmail: varchar("contact_email", { length: 255 }),
    contactName: varchar("contact_name", { length: 255 }),
    domainRating: integer("domain_rating"),
    relevanceScore: real("relevance_score"),
    tactic: varchar("tactic", { length: 50 }).notNull(),
    status: varchar("status", { length: 50 }).notNull().default("discovered"),
    outreachSequence: jsonb("outreach_sequence").default([]),
    // When a draft was prepared. Nothing here records a mail, because none is sent.
    draftedAt: timestamp("drafted_at"),
    // What was seen on the other site's page (`link-verification.ts`), never a status
    // somebody expects: live, wrong_target, unverifiable, missing or lost.
    linkState: varchar("link_state", { length: 20 }),
    linkEvidence: jsonb("link_evidence"),
    linkFirstSeen: timestamp("link_first_seen"),
    linkLastSeen: timestamp("link_last_seen"),
    linkCheckedAt: timestamp("link_checked_at"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (table) => ({
    clientStatusIdx: index("idx_links_client_status").on(table.clientId, table.status),
    clientReferringDomainIdx: uniqueIndex("uq_link_prospects_client_referring_domain").on(
      table.clientId,
      table.referringDomain,
    ),
  }),
);

// ─── Page Engagement (PostHog Aggregates) ────────────────────────────────────

export const pageEngagement = pgTable(
  "page_engagement",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    clientId: uuid("client_id")
      .notNull()
      .references(() => clients.id),
    pagePath: varchar("page_path", { length: 500 }).notNull(),
    // The mean length of the whole sessions that viewed the page. The column name is
    // older than that finding: PostHog has no time spent on one page.
    avgTimeOnPage: real("avg_time_on_page"),
    avgScrollDepth: real("avg_scroll_depth"),
    bounceRate: real("bounce_rate"),
    exitRate: real("exit_rate"),
    uniqueVisitors: integer("unique_visitors"),
    totalPageviews: integer("total_pageviews"),
    period: varchar("period", { length: 30 }).notNull(),
    // The complete UTC day the row is of. Null on rows from before migration 0012,
    // which covered the 24 hours before `computedAt`.
    measuredOn: date("measured_on", { mode: "string" }),
    // Sessions that viewed the page, those that ended on it, and those that ended on
    // it after a CTA click or form attempt there. Null when nobody counted.
    sessions: integer("sessions"),
    exits: integer("exits"),
    exitsAfterAction: integer("exits_after_action"),
    ctaClicks: integer("cta_clicks"),
    formAttempts: integer("form_attempts"),
    // Sessions that started on the page, by channel and device (LandingSegment[]).
    landings: jsonb("landings"),
    computedAt: timestamp("computed_at").notNull().defaultNow(),
  },
  (table) => ({
    clientPeriodIdx: index("idx_engagement_client_period").on(table.clientId, table.period),
    clientPageDayIdx: uniqueIndex("uq_page_engagement_client_page_day").on(
      table.clientId,
      table.pagePath,
      table.measuredOn,
    ),
  }),
);

// ─── LLM Usage Tracking ─────────────────────────────────────────────────────

export const llmUsage = pgTable("llm_usage", {
  id: uuid("id").primaryKey().defaultRandom(),
  clientId: uuid("client_id")
    .notNull()
    .references(() => clients.id),
  module: varchar("module", { length: 50 }).notNull(),
  tier: varchar("tier", { length: 20 }).notNull(),
  purpose: text("purpose").notNull(),
  inputTokens: integer("input_tokens").notNull(),
  outputTokens: integer("output_tokens").notNull(),
  cost: real("cost").notNull(),
  timestamp: timestamp("timestamp").notNull().defaultNow(),
});

// ─── Action Outcomes (Feedback Loop) ─────────────────────────────────────────

export const actionOutcomes = pgTable("action_outcomes", {
  id: uuid("id").primaryKey().defaultRandom(),
  clientId: uuid("client_id")
    .notNull()
    .references(() => clients.id),
  module: varchar("module", { length: 50 }).notNull(),
  action: text("action").notNull(),
  executedAt: timestamp("executed_at").notNull(),
  measuredAt: timestamp("measured_at"),
  positionBefore: integer("position_before"),
  positionAfter: integer("position_after"),
  trafficBefore: integer("traffic_before"),
  trafficAfter: integer("traffic_after"),
  success: boolean("success"),
  learnings: text("learnings"),
  memoryRecordId: uuid("memory_record_id"),
  memoryPromotedAt: timestamp("memory_promoted_at"),
  memoryPromotionError: text("memory_promotion_error"),
});

// ─── Job Execution Log ───────────────────────────────────────────────────────

export const jobExecutions = pgTable(
  "job_executions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    jobName: varchar("job_name", { length: 100 }).notNull(),
    clientId: uuid("client_id"),
    status: varchar("status", { length: 20 }).notNull(),
    startedAt: timestamp("started_at").notNull().defaultNow(),
    completedAt: timestamp("completed_at"),
    durationMs: integer("duration_ms"),
    error: text("error"),
    metadata: jsonb("metadata").default({}),
  },
  (table) => ({
    jobNameIdx: index("idx_jobs_name").on(table.jobName),
    startedAtIdx: index("idx_jobs_started").on(table.startedAt),
  }),
);
