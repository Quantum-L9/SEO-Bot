/* L9_META
 * layer: module
 * role: seo_bot_engine
 * status: active
 */

/**
 * ═══════════════════════════════════════════════════════════════════════════════
 * L9 SEO Bot - Configuration Loader
 * Validates all environment variables at startup via Zod schemas.
 * Fails fast with clear error messages if config is invalid.
 * ═══════════════════════════════════════════════════════════════════════════════
 */

import { z } from "zod";
// The rollout ladder's single definition. `mode.ts` is dependency-free, so this
// import cannot cycle — and keeping the list beside the rank logic that reads it
// is what stops the enum and the ladder drifting apart.
import { INTELLIGENCE_MODES } from "../intelligence/mode.js";
import { applyMemoryAliases } from "./memory-aliases.js";
import {
  applyLocalEnvFile,
  ConfigBeforeHydrationError,
  infisicalBootstrapConfigured,
  isSecretsPlaneReady,
  isSecureEndpoint,
} from "./secrets-plane.js";

export { ConfigBeforeHydrationError };

// Applied once at module load, where `dotenv.config()` used to run, under the
// vault-first rule: with the Infisical bootstrap present only INFISICAL_* keys
// come from `.env` (src/core/secrets-plane.ts). Not done inside loadConfig(),
// which request handlers reach through getConfig().
applyLocalEnvFile();

/** `KEY=` in .env is unset, not a zero-length secret. */
const blankToUndefined = (value: unknown) =>
  typeof value === "string" && value.trim() === "" ? undefined : value;

function isTimeZone(value: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

const envSchema = z.object({
  // Self-hosted Infisical endpoint. Read by the secrets loader before this
  // schema is parsed, so boot.ts enforces https there too; declared here so a
  // plain-http value is also reported with the rest of the configuration.
  INFISICAL_SITE_URL: z.preprocess(
    blankToUndefined,
    z
      .string()
      .url()
      .refine((value) => isSecureEndpoint(value), "must be an https URL")
      .optional(),
  ),

  // Database
  DATABASE_URL: z.string().url(),
  REDIS_URL: z.string().url(),

  // PostHog
  POSTHOG_API_URL: z.string().url(),
  POSTHOG_PERSONAL_API_KEY: z.string().min(1),

  // Paid work: the weekly behavior report (one LLM call per client and week) for
  // clients without a PostHog key of their own, whose data is read with the shared
  // key. Their free data pull runs either way. A client with its own key gets the
  // report whatever this says, unless a release filled in its project id. Off
  // unless "true" or "1".
  BEHAVIOR_INSIGHTS_SHARED_KEY_ENABLED: z.preprocess(
    blankToUndefined,
    z
      .enum(["true", "1", "false", "0"])
      .default("false")
      .transform((value) => value === "true" || value === "1"),
  ),

  // DataForSEO
  DATAFORSEO_LOGIN: z.string().min(1),
  DATAFORSEO_PASSWORD: z.string().min(1),
  // Per-request HTTP timeout for the DataForSEO client. The live SERP endpoint
  // (google/organic/live/advanced) routinely needs longer than 30s under load —
  // golden runs #35/#36 timed out consecutively at exactly 30s. Validated here
  // so a blank, non-numeric, or non-positive deployment value fails at startup
  // rather than reaching axios as NaN and failing every provider request.
  DATAFORSEO_TIMEOUT_MS: z.coerce.number().int().positive().default(90_000),
  // Cap on keywords per client in one scheduled run of serp:check-rankings and
  // of serp:competitor-analysis. Dropped keywords are named in a warning.
  SERP_MAX_KEYWORDS_PER_RUN: z.coerce.number().int().min(1).max(1000).default(100),
  // Opt-in paid work: how many keywords competitor analysis covers for a client
  // that has no critical or high keyword. 0 = none. At most 3, because the weekly
  // surpass plan reads at most three pending gaps per client.
  SERP_UNRANKED_COMPETITOR_KEYWORDS: z.coerce.number().int().min(0).max(3).default(0),
  // Opt-in paid work: how many keywords per client one serp:check-rankings run
  // also looks up on Google Maps, a separate paid search. 0 = none.
  SERP_MAPS_KEYWORDS_PER_RUN: z.coerce.number().int().min(0).max(100).default(0),

  // Google APIs
  PAGESPEED_API_KEY: z.string().min(1),
  GOOGLE_SERVICE_ACCOUNT_JSON: z.string().optional(),
  GOOGLE_SEARCH_CONSOLE_SITE_URL: z.string().optional(),
  // Reading a client's Search Console with a Google user's consent (ADR-0030): the OAuth
  // client, and the address of this server that Google answers to.
  GOOGLE_OAUTH_CLIENT_ID: z.preprocess(blankToUndefined, z.string().min(1).optional()),
  GOOGLE_OAUTH_CLIENT_SECRET: z.preprocess(blankToUndefined, z.string().min(16).optional()),
  GOOGLE_OAUTH_REDIRECT_URL: z.preprocess(
    blankToUndefined,
    z
      .string()
      .url()
      .refine((value) => isSecureEndpoint(value, true), "must be an https URL")
      .optional(),
  ),

  // LLM — @quantum-l9/llm-router. Optional at boot: the build path calls
  // DeepSeek directly, so neither key is needed to start the server. A module
  // that needs one resolves it with requireConfigKey() and fails when called,
  // naming the key (MissingConfigKeyError).
  OPENROUTER_API_KEY: z.preprocess(blankToUndefined, z.string().min(1).optional()),
  PERPLEXITY_API_KEY: z.preprocess(blankToUndefined, z.string().min(1).optional()),
  // Build-intelligence calls DeepSeek directly. Absent key fails that path
  // before dispatch; model and base URL are validated here when present.
  DEEPSEEK_API_KEY: z.preprocess(blankToUndefined, z.string().min(1).optional()),
  DEEPSEEK_MODEL: z.string().min(1).default("deepseek-v4-pro"),
  DEEPSEEK_BASE_URL: z
    .string()
    .url()
    .refine((value) => isSecureEndpoint(value), "must be an https URL (it carries the API key)")
    .default("https://api.deepseek.com"),
  // Optional JSON files that replace a shipped default. Each file's contents
  // are validated fail-closed by its reader: the DeepSeek provider map at boot
  // (src/build-intelligence/deepseek-provider-config.ts), the LLM port's task
  // profiles on first use (src/llm/profile-config.ts).
  DEEPSEEK_PROVIDER_CONFIG_PATH: z.preprocess(blankToUndefined, z.string().min(1).optional()),
  LLM_PROFILE_CONFIG_PATH: z.preprocess(blankToUndefined, z.string().min(1).optional()),
  // Semantic content judge (ADR-0019): `advisory` reports its findings without
  // failing a route; `blocking` lets an evidenced finding fail one.
  // Deterministic checks block in both modes.
  SEO_BOT_JUDGE_ENFORCEMENT: z.preprocess(
    blankToUndefined,
    z.enum(["advisory", "blocking"]).default("advisory"),
  ),

  // Governed cross-agent memory (l9-graphiti-memory HTTP MCP). Default required.
  // Blank L9_MEMORY_TOKEN aliases GRAPHITI_MCP_TOKEN via applyMemoryAliases().
  L9_MEMORY_MODE: z.enum(["disabled", "optional", "required"]).default("required"),
  L9_MEMORY_URL: z.preprocess(
    blankToUndefined,
    z
      .string()
      .url()
      .refine(
        (value) => isSecureEndpoint(value, true),
        "must be https unless it is a loopback address (it carries the memory token)",
      )
      .optional(),
  ),
  L9_MEMORY_TOKEN: z.preprocess(blankToUndefined, z.string().min(1).optional()),
  L9_MEMORY_TOKEN_BUDGET: z.coerce.number().int().min(128).max(64000).default(1200),
  L9_MEMORY_MAX_RECORDS: z.coerce.number().int().min(1).max(200).default(40),

  // Cross-repo handoff: shared secret presented by Website-Bot as a Bearer
  // token to POST /api/clients/register. REQUIRED for that route — when unset,
  // registration fails closed (401) rather than accepting anonymous upserts.
  // Must match Website-Bot's SEO_BOT_API_KEY secret.
  SEO_BOT_API_KEY: z.string().optional(),

  // Operator API/dashboard auth. Shared secret required (Basic password or
  // Bearer token) to reach any operator route except /health and the
  // machine-authenticated /api/clients/register. When unset, the operator API
  // is locked (401) — fail closed. Set this to enable dashboard access.
  OPERATOR_API_KEY: z.string().optional(),

  // Advertising-Bot's own machine credential (ADR-0029). It opens /api/advertising/*
  // and nothing else, and no other key opens that surface. When unset, the surface is
  // locked (401). It names the caller only: which clients it may ask about is set per
  // client by the operator.
  ADVERTISING_BOT_API_KEY: z.preprocess(blankToUndefined, z.string().min(32).optional()),

  // Comma-separated CORS allow-list for the operator API. When unset, CORS is
  // disabled (same-origin only) — the safe default for an operator-only surface.
  DASHBOARD_ALLOWED_ORIGINS: z.string().optional(),

  // Reporting SQL plane (ADR-0015). The agent read surface is OPT-IN: when this
  // is unset, /api/reporting/* is reachable by the operator key only and no
  // agent audience exists. Set it to give IgorBot / n8n / LLM tooling access to
  // the masked, identity-free projections — never the operator key, which would
  // hand an agent client names, domains, and contact PII.
  REPORTING_AGENT_API_KEY: z.string().optional(),

  // Intelligence plane (ADR-0016). Opportunities scoring at or above this
  // threshold are eligible to become action proposals; everything below is
  // recorded and left for the next cycle. Raising it makes the bot more
  // conservative without disabling reasoning.
  INTELLIGENCE_MIN_OPPORTUNITY_SCORE: z.coerce.number().min(0).default(20),
  // Per-run ceiling on how many opportunities may be turned into proposals for
  // one client. Bounds blast radius when a client suddenly produces many signals.
  INTELLIGENCE_MAX_ACTIONS_PER_RUN: z.coerce.number().int().min(0).max(100).default(3),
  // Days a signal fingerprint stays suppressed after being observed, so the same
  // observation does not regenerate the same opportunity every cycle.
  INTELLIGENCE_SIGNAL_COOLDOWN_DAYS: z.coerce.number().int().min(0).max(90).default(7),
  // Age at which an opportunity that has stopped recurring is marked `expired`
  // (ADR-0016 contract C3). MUST exceed INTELLIGENCE_SIGNAL_COOLDOWN_DAYS: inside
  // the cooldown a repeat observation is suppressed and writes no new opportunity
  // row, so a shorter window would read ordinary suppression as the problem
  // having gone away. `assertLifecycleConfig` enforces the relationship.
  INTELLIGENCE_OPPORTUNITY_EXPIRY_DAYS: z.coerce.number().int().min(1).max(365).default(30),
  // Intelligence plane contract C2. When false, the plane reasons entirely
  // deterministically and every proposal keeps the action its static template
  // chose. This is the only switch that makes the plane spend tokens of its own,
  // and turning it off must never stop the bot reasoning — availability of a
  // model is not allowed to be a dependency of the loop.
  // Matches TRUST_PROXY's shape, and for the same reason: `z.coerce.boolean()`
  // treats every non-empty string as true, so `=false` in an env file would
  // ENABLE the one feature here that spends money.
  INTELLIGENCE_LLM_PLANNING_ENABLED: z
    .string()
    .optional()
    .transform((v) => v === "true" || v === "1"),
  // Per-sweep ceiling on proposals sent for model ranking. This is the plane's
  // only token-spending step; an unbounded sweep after an unusual day is the one
  // place a deterministic-by-design system could produce a surprising bill.
  INTELLIGENCE_SYNTHESIS_BATCH_SIZE: z.coerce.number().int().min(1).max(100).default(10),
  // Attribution windows: how long before/after an action is measured.
  INTELLIGENCE_BASELINE_DAYS: z.coerce.number().int().min(1).max(90).default(14),
  INTELLIGENCE_MEASUREMENT_DAYS: z.coerce.number().int().min(1).max(180).default(28),

  // Rollout ladder for the intelligence plane (hardening contract C5). Installing
  // the plane and ENABLING it are two decisions, and this is the second one, so a
  // production cutover is staged rather than a deploy that turns everything on at
  // the moment the image starts.
  //
  // Defaults to `off`: a fresh install reasons about nothing until an operator
  // says otherwise. That is the conservative direction — the failure mode of the
  // wrong default here is "the bot did nothing", not "the bot acted on a database
  // it had never seen before".
  //
  // See src/intelligence/mode.ts for what each rung grants. `full` deliberately
  // does NOT grant outreach or site mutation; both need their own flag below.
  INTELLIGENCE_MODE: z.enum(INTELLIGENCE_MODES).default("off"),
  // Out-of-ladder capability: queueing the outreach follow-up job, which sends
  // mail to third parties. Irreversible, so it is never implied by a mode.
  //
  // Matches INTELLIGENCE_LLM_PLANNING_ENABLED's shape, and for the same reason:
  // `z.coerce.boolean()` treats every non-empty string as true, so
  // `INTELLIGENCE_ALLOW_OUTREACH_ROUTING=false` in an env file would ENABLE it.
  INTELLIGENCE_ALLOW_OUTREACH_ROUTING: z
    .string()
    .optional()
    .transform((v) => v === "true" || v === "1"),
  // Out-of-ladder capability: queueing jobs classed as site-mutating. No such
  // job writes today: the site-source write path is retired in code and site
  // source is mutated only by Website-Bot (AGENTS §9). The surpass-plan job stays
  // off TRIGGERABLE_JOBS regardless; this flag is the second lock, not a
  // replacement for the first.
  INTELLIGENCE_ALLOW_SITE_MUTATION: z
    .string()
    .optional()
    .transform((v) => v === "true" || v === "1"),

  // Email Outreach
  SMTP_HOST: z.string().default("smtp.sendgrid.net"),
  SMTP_PORT: z.coerce.number().default(587),
  SMTP_USER: z.string().default("apikey"),
  SMTP_PASSWORD: z.string().optional(),
  OUTREACH_FROM_EMAIL: z.string().email().optional(),
  OUTREACH_FROM_NAME: z.string().optional(),

  // Hunter.io
  HUNTER_API_KEY: z.string().optional(),

  // Citation Services
  BRIGHTLOCAL_API_KEY: z.string().optional(),

  // Bot Config
  BOT_PORT: z.coerce.number().default(3100),
  BOT_LOG_LEVEL: z.enum(["trace", "debug", "info", "warn", "error", "fatal"]).default("info"),
  // The zone every cron time in src/core/scheduler.ts is meant in. Blank is unset, and a
  // name the runtime does not know is refused here instead of when the first job is scheduled.
  BOT_TIMEZONE: z.preprocess(
    blankToUndefined,
    z
      .string()
      .refine(isTimeZone, "must be an IANA time zone, such as America/New_York")
      .default("America/New_York"),
  ),
  // Trust X-Forwarded-For. Set true when the API runs behind a reverse proxy /
  // tunnel (Caddy/nginx/Cloudflare) so request.ip — and the per-IP rate limiter
  // — reflect the real client IP rather than the proxy's. Default false (do not
  // trust XFF) to avoid IP spoofing when not behind a trusted proxy.
  TRUST_PROXY: z
    .string()
    .optional()
    .transform((v) => v === "true" || v === "1"),

  // Notifications
  OPERATOR_EMAIL: z.string().email().optional(),
  OPERATOR_CC_EMAIL: z.string().email().optional(),
  TELEGRAM_BOT_TOKEN: z.string().optional(),
  TELEGRAM_CHAT_ID: z.string().optional(),

  // Budget — @quantum-l9/llm-router surge-aware model
  DEFAULT_CLIENT_MONTHLY_BUDGET: z.coerce.number().min(0).default(200.0),
  DEFAULT_CLIENT_WEEKLY_TARGET: z.coerce.number().default(50.0),
  DEFAULT_CLIENT_WEEKLY_CEILING: z.coerce.number().default(100.0),
  GLOBAL_MONTHLY_HARD_CEILING: z.coerce.number().default(2000.0),
  SURGE_THRESHOLD: z.coerce.number().default(0.6),
  // The client and global ceilings and the daily cap also bound DataForSEO calls,
  // in builds and in scheduled jobs (src/build-intelligence/spend-ledger.ts).
  // Hard daily spend cap (USD), required in production like the monthly budget
  // (see configSchema). Elsewhere blank or unset = no daily cap; the
  // weekly, monthly and global ceilings still apply. 0 = paid provider calls are
  // off (src/core/paid-calls.ts). Before 2026-12-23 a 0 meant no cap.
  DAILY_SPEND_CAP: z.preprocess(blankToUndefined, z.coerce.number().min(0).optional()),

  // Execution Policy
  // The highest risk level that may run without approval. It only tightens:
  // critical actions, and the outreach, publishing and irreversible classes in
  // src/core/execution-policy.ts, need approval at every value.
  AUTO_EXECUTE_THRESHOLD: z.enum(["low", "medium", "high"]).default("high"),

  // Site target (C-01 / GAP-08). The site-source write transport is retired in
  // code (AGENTS §9): SEO-Bot records improvement proposals only, and site source
  // is owned and mutated only by Website-Bot. WEBSITE_BOT_REPO and
  // SITE_SOURCE_BRANCH still name the target on those proposal records; no key
  // here enables a write, and SITE_DEPLOY_DRY_RUN no longer switches anything
  // (every run is dry-run). All optional so startup never fails.
  GITHUB_TOKEN: z.string().optional(),
  VERCEL_DEPLOY_HOOK: z.string().optional(),
  WEBSITE_BOT_REPO: z.string().optional(),
  SITE_SOURCE_BRANCH: z.string().default("main"),
  SITE_DEPLOY_DRY_RUN: z.string().optional(),
  // Comma-separated site-credential variable names that an env:// reference in
  // a handoff may resolve, beyond the built-in GITHUB_TOKEN and
  // VERCEL_DEPLOY_HOOK (src/services/secret-ref.ts). Website-Bot's default
  // reference, SEO_BOT_SITE_GITHUB_TOKEN, is not built in: list it here. This
  // bot's own secrets are never resolvable, whatever is listed here.
  SITE_CREDENTIAL_ENV_NAMES: z.string().optional(),

  // Discoverability (campaign 10, ADR-0020). The shared check contract lives in
  // Website-Bot; this is "bundled" (the copy in this build, held to its digest), an https
  // URL pinned to a commit, or an absolute path.
  // Unset ⇒ the verifier fails closed with a critical finding.
  DISCOVERABILITY_CONTRACT_SOURCE: z.preprocess(blankToUndefined, z.string().min(1).optional()),
  // Cap on keywords/queries per client run for rank and AI-citation monitoring.
  DISCOVERABILITY_MAX_KEYWORDS: z.coerce.number().int().min(1).max(20).default(5),
  // Transport surveillance (F-012): certificate expiry alerts as a warning
  // under WARN days and as critical at CRITICAL days or less.
  DISCOVERABILITY_CERT_WARN_DAYS: z.coerce.number().int().min(1).max(365).default(21),
  DISCOVERABILITY_CERT_CRITICAL_DAYS: z.coerce.number().int().min(0).max(365).default(7),
  // Search submission is dry-run unless this is exactly "false" (fail safe:
  // a typo keeps it dry). NODE_ENV=test always forces dry-run.
  SEARCH_SUBMISSION_DRY_RUN: z
    .string()
    .optional()
    .transform((v) => v !== "false"),
  SEARCH_SUBMISSION_MAX_URLS: z.coerce.number().int().min(1).max(10000).default(100),
  // IndexNow: endpoint of a participating engine (https://<searchengine>/indexnow)
  // and the site key (8–128 chars [A-Za-z0-9-]) hosted on the client origin.
  INDEXNOW_ENDPOINT: z.preprocess(blankToUndefined, z.string().url().optional()),
  INDEXNOW_KEY: z.preprocess(blankToUndefined, z.string().min(1).optional()),
  INDEXNOW_KEY_LOCATION: z.preprocess(blankToUndefined, z.string().url().optional()),
  BING_WEBMASTER_API_KEY: z.preprocess(blankToUndefined, z.string().min(1).optional()),
});

/**
 * The operator key and the reporting agent key must be DIFFERENT secrets.
 * Sharing one collapses the audience split: the agent surface would resolve to
 * the operator audience (checked first) and receive client names, domains, and
 * contact PII — exactly what the masked plane exists to prevent. Fail at
 * startup rather than leaking on the first request.
 */
const configSchema = envSchema.superRefine((value, ctx) => {
  // The per-site limits have a default (200 USD a month) or none (the day). In production both
  // must be stated: the environment is read here because `value` already holds the defaults.
  for (const limit of ["DAILY_SPEND_CAP", "DEFAULT_CLIENT_MONTHLY_BUDGET"] as const) {
    if (process.env.NODE_ENV === "production" && !process.env[limit]?.trim()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [limit],
        message: "is required when NODE_ENV=production: state the site's spending limit in USD",
      });
    }
  }
  if (
    value.OPERATOR_API_KEY &&
    value.REPORTING_AGENT_API_KEY &&
    value.OPERATOR_API_KEY === value.REPORTING_AGENT_API_KEY
  ) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["REPORTING_AGENT_API_KEY"],
      message:
        "must not equal OPERATOR_API_KEY — the reporting agent surface requires its own secret",
    });
  }
  for (const other of ["SEO_BOT_API_KEY", "OPERATOR_API_KEY", "REPORTING_AGENT_API_KEY"] as const) {
    if (value.ADVERTISING_BOT_API_KEY && value.ADVERTISING_BOT_API_KEY === value[other]) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["ADVERTISING_BOT_API_KEY"],
        message: `must not equal ${other}: Advertising-Bot requires its own secret`,
      });
    }
  }
  if (value.L9_MEMORY_MODE === "required" && !value.L9_MEMORY_TOKEN) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["L9_MEMORY_TOKEN"],
      message:
        "is required when L9_MEMORY_MODE=required — set L9_MEMORY_TOKEN or GRAPHITI_MCP_TOKEN",
    });
  }
  if (value.L9_MEMORY_MODE === "required" && !value.L9_MEMORY_URL) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["L9_MEMORY_URL"],
      message: "is required when L9_MEMORY_MODE=required",
    });
  }
});

export type EnvConfig = z.infer<typeof envSchema>;

let _config: EnvConfig | null = null;

export function loadConfig(): EnvConfig {
  if (_config) return _config;
  // Fail closed: with Infisical configured, validating now would read (and
  // cache) an environment that does not yet hold the vault's values.
  if (infisicalBootstrapConfigured() && !isSecretsPlaneReady()) {
    throw new ConfigBeforeHydrationError();
  }
  applyMemoryAliases();

  const result = configSchema.safeParse(process.env);

  if (!result.success) {
    const errors = result.error.issues.map(
      (issue) => `  ${issue.path.join(".")}: ${issue.message}`,
    );
    console.error("═══ L9 SEO Bot - Configuration Error ═══");
    console.error("The following environment variables are missing or invalid:");
    console.error(errors.join("\n"));
    console.error("═══════════════════════════════════════════");
    process.exit(1);
  }

  _config = result.data;
  return _config;
}

/**
 * DATABASE_URL alone, held to the same rule as the whole configuration. A migration needs nothing
 * else, and the deploy starts it with the vault's values only (.l9/deployment.yaml, `migrations`).
 */
export function loadDatabaseUrl(): string {
  if (infisicalBootstrapConfigured() && !isSecretsPlaneReady()) {
    throw new ConfigBeforeHydrationError();
  }
  const result = envSchema.shape.DATABASE_URL.safeParse(process.env.DATABASE_URL);
  if (!result.success) {
    throw new Error(
      `DATABASE_URL: ${result.error.issues.map((issue) => issue.message).join("; ")}`,
    );
  }
  return result.data;
}

export function getConfig(): EnvConfig {
  if (!_config) return loadConfig();
  return _config;
}
