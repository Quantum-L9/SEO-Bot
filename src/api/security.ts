/* L9_META
 * layer: api
 * role: seo_bot_engine
 * status: active
 */

/**
 * ═══════════════════════════════════════════════════════════════════════════════
 * L9 SEO Bot - API Security Middleware
 *
 * Two onRequest hooks, registered before all routes:
 *   1. Fixed-window per-IP rate limiter (dependency-free, single-instance).
 *   2. Split authentication (shared secret via Basic password or Bearer):
 *      - /api/build-intelligence/* → SEO_BOT_API_KEY machine credential only
 *        (the Website-Bot machine-auth surface);
 *      - /api/reporting/*          → OPERATOR_API_KEY (operator audience) or
 *        REPORTING_AGENT_API_KEY (masked agent audience). The credential — not
 *        the request — decides which column projections are reachable;
 *      - /api/advertising/*        → ADVERTISING_BOT_API_KEY machine credential only
 *        (ADR-0029), which opens nothing else;
 *      - other protected routes    → OPERATOR_API_KEY only (dashboard/operator).
 *
 * Fail-closed: if the surface's own key is unset, its protected routes return
 * 401. Exempt: /health (liveness), /api/clients/register (authenticated by
 * its own SEO_BOT_API_KEY machine handoff inside the route) and the address Google
 * answers a Search Console consent to (authenticated by this server's own signature on
 * the link, ADR-0030).
 * ═══════════════════════════════════════════════════════════════════════════════
 */

import { timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { getConfig } from "../core/config.js";
import { createModuleLogger } from "../core/logger.js";
import type { ReportingActor } from "../reporting/query-gateway.js";

const logger = createModuleLogger("api:security");

declare module "fastify" {
  interface FastifyRequest {
    /**
     * Set by the reporting auth branch below. Its `audience` is what the query
     * compiler uses to pick a column projection, so it is resolved once here,
     * from the credential presented, and never from anything in the request body.
     */
    reportingActor?: ReportingActor;
    /**
     * True once ADVERTISING_BOT_API_KEY was presented. The advertising routes refuse a
     * request without it, so a path this hook read as another surface reaches nothing.
     */
    advertisingBot?: boolean;
  }
}

/** Where Google answers a Search Console consent (search-console-consent.ts). */
export const SEARCH_CONSOLE_CONSENT_PATH = "/google/search-console/consent";

/** Routes reachable without operator auth. */
const AUTH_EXEMPT = ["/health", "/api/clients/register", SEARCH_CONSOLE_CONSENT_PATH];

const RATE_WINDOW_MS = 60_000;
const RATE_MAX_DEFAULT = 120; // requests / IP / minute
const RATE_MAX_STRICT = 10; // stricter cap for expensive/abusable routes
const RATE_MAX_BUCKETS = 20_000; // memory guard

interface RateBucket {
  count: number;
  resetAt: number;
}
const buckets = new Map<string, RateBucket>();

/** Constant-time string compare (avoids leaking the secret via timing). */
export function constantTimeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

/**
 * Extract the presented secret from an Authorization header.
 * Supports `Bearer <token>` and HTTP `Basic <base64(user:pass)>` (the password
 * portion is used, so browsers can authenticate via a native login prompt).
 * Returns null when no usable credential is present.
 */
export function parseAuthSecret(header: string | undefined): string | null {
  if (typeof header !== "string") return null;
  if (header.startsWith("Bearer ")) {
    const token = header.slice("Bearer ".length).trim();
    return token || null;
  }
  if (header.startsWith("Basic ")) {
    try {
      const decoded = Buffer.from(header.slice("Basic ".length).trim(), "base64").toString("utf8");
      const sep = decoded.indexOf(":");
      const pass = sep >= 0 ? decoded.slice(sep + 1) : decoded;
      return pass || null;
    } catch {
      return null;
    }
  }
  return null;
}

/** True when the path belongs to the reporting SQL plane (ADR-0015). */
export function isReportingSurface(pathname: string): boolean {
  return pathname === "/api/reporting" || pathname.startsWith("/api/reporting/");
}

/** True when the path belongs to Advertising-Bot's machine surface (ADR-0029). */
export function isAdvertisingSurface(pathname: string): boolean {
  return pathname === "/api/advertising" || pathname.startsWith("/api/advertising/");
}

/**
 * True when the path is a rate-limited-stricter, expensive/abusable route.
 *
 * `/api/reporting/query` belongs here on cost, not on trust: each call is a
 * portfolio-scale read holding a connection for up to its audience's statement
 * timeout. At the default 120/min an automated caller could hold more database
 * time per minute than there are minutes, so the cheap listing endpoints
 * (`/views`, `/refresh-status`) stay on the default cap and only the read is
 * capped hard.
 */
export function isStrictRateLimited(pathname: string): boolean {
  return (
    pathname === "/api/clients/register" ||
    pathname === "/api/reporting/query" ||
    pathname === SEARCH_CONSOLE_CONSENT_PATH ||
    /^\/api\/clients\/[^/]+\/trigger$/.test(pathname)
  );
}

function pathname(url: string): string {
  const q = url.indexOf("?");
  return q >= 0 ? url.slice(0, q) : url;
}

function isAuthExempt(path: string): boolean {
  return AUTH_EXEMPT.some((p) => path === p || path.startsWith(`${p}/`));
}

export function registerApiSecurity(app: FastifyInstance): void {
  // ── 1. Rate limiter (runs first, so unauthenticated floods are also capped) ──
  app.addHook("onRequest", async (request: FastifyRequest, reply: FastifyReply) => {
    const now = Date.now();
    // Bound memory under IP churn: prune expired buckets, then hard-evict the
    // oldest-inserted entries if we're still over the cap (a burst of unique IPs
    // within a single window won't have expired yet). Map preserves insertion
    // order, so the first keys are the oldest.
    if (buckets.size > RATE_MAX_BUCKETS) {
      for (const [k, b] of buckets) if (b.resetAt <= now) buckets.delete(k);
      while (buckets.size > RATE_MAX_BUCKETS) {
        const oldest = buckets.keys().next().value;
        if (oldest === undefined) break;
        buckets.delete(oldest);
      }
    }
    const path = pathname(request.url);
    const strict = isStrictRateLimited(path);
    const max = strict ? RATE_MAX_STRICT : RATE_MAX_DEFAULT;
    const key = `${request.ip}:${strict ? "s" : "d"}`;
    let bucket = buckets.get(key);
    if (!bucket || bucket.resetAt <= now) {
      bucket = { count: 0, resetAt: now + RATE_WINDOW_MS };
      buckets.set(key, bucket);
    }
    bucket.count += 1;
    if (bucket.count > max) {
      reply.header("Retry-After", Math.ceil((bucket.resetAt - now) / 1000));
      logger.warn({ ip: request.ip, path }, "Rate limit exceeded");
      return reply.status(429).send({ error: "rate limit exceeded" });
    }
  });

  // ── 2. Split authentication (least-privilege seam) ───────────────────────────
  //
  // Two surfaces, two credentials:
  //   - /api/build-intelligence/* is the machine-auth surface. Only the
  //     SEO_BOT_API_KEY machine credential is accepted; Website-Bot is the
  //     named consumer of l9.website-intelligence/v1 and calls these endpoints
  //     at build time (WEBSITE_INTELLIGENCE_LOCK). The operator key is
  //     deliberately rejected here so the dashboard key never grants build
  //     intelligence access.
  //   - Every other protected route is the operator surface and accepts only
  //     OPERATOR_API_KEY.
  //   - /health stays public; /api/clients/register authenticates its own
  //     SEO_BOT_API_KEY machine handoff inside the route.
  //
  // Both surfaces fail closed when their own key is unset.
  app.addHook("onRequest", async (request: FastifyRequest, reply: FastifyReply) => {
    const path = pathname(request.url);
    if (isAuthExempt(path)) return;

    const presented = parseAuthSecret(request.headers.authorization);

    // ── Reporting plane: two audiences, two secrets ──────────────────────────
    // The operator key resolves to the `operator` audience (client names,
    // domains, contact PII). The separate REPORTING_AGENT_API_KEY resolves to
    // the `agent` audience, which only ever reaches masked projections. The
    // agent surface is opt-in: unset means agents have no access at all.
    // config.ts fails startup if the two secrets are equal.
    if (isReportingSurface(path)) {
      const { OPERATOR_API_KEY: operatorKey, REPORTING_AGENT_API_KEY: agentKey } = getConfig();

      if (!operatorKey && !agentKey) {
        logger.error({ path }, "No reporting key configured; the reporting plane is locked");
        reply.header("WWW-Authenticate", 'Basic realm="L9 SEO Bot"');
        return reply.status(401).send({ error: "authentication not configured" });
      }

      if (presented !== null && operatorKey && constantTimeEqual(presented, operatorKey)) {
        request.reportingActor = {
          id: "operator",
          type: "human",
          surface: "api:reporting",
          audience: "operator",
        };
        return;
      }

      if (presented !== null && agentKey && constantTimeEqual(presented, agentKey)) {
        request.reportingActor = {
          id: "reporting-agent",
          type: "agent",
          surface: "api:reporting",
          audience: "agent",
        };
        return;
      }

      logger.warn({ ip: request.ip, path }, "Rejected unauthenticated reporting request");
      reply.header("WWW-Authenticate", 'Basic realm="L9 SEO Bot"');
      return reply.status(401).send({ error: "unauthorized" });
    }

    // ── Advertising-Bot: its own key, on its own routes, as a Bearer token ───
    if (isAdvertisingSurface(path)) {
      const { ADVERTISING_BOT_API_KEY: advertisingKey } = getConfig();
      const bearer = request.headers.authorization?.startsWith("Bearer ") ? presented : null;
      if (advertisingKey && bearer !== null && constantTimeEqual(bearer, advertisingKey)) {
        request.advertisingBot = true;
        return;
      }
      logger.warn({ ip: request.ip, path }, "Rejected unauthenticated advertising request");
      reply.header("WWW-Authenticate", 'Bearer realm="L9 SEO Bot"');
      return reply
        .status(401)
        .send({ error: advertisingKey ? "unauthorized" : "authentication not configured" });
    }

    const machine = path.startsWith("/api/build-intelligence/");

    const expectedKey = machine ? getConfig().SEO_BOT_API_KEY : getConfig().OPERATOR_API_KEY;
    if (!expectedKey) {
      logger.error(
        { path },
        machine
          ? "No SEO_BOT_API_KEY machine key configured; build intelligence is locked"
          : "No operator key configured; API is locked",
      );
      reply.header("WWW-Authenticate", 'Basic realm="L9 SEO Bot"');
      return reply.status(401).send({ error: "authentication not configured" });
    }

    const accepted = presented !== null && constantTimeEqual(presented, expectedKey);
    if (!accepted) {
      logger.warn({ ip: request.ip, path }, "Rejected unauthenticated request");
      reply.header("WWW-Authenticate", 'Basic realm="L9 SEO Bot"');
      return reply.status(401).send({ error: "unauthorized" });
    }
  });
}

/** Test hook: clear the in-memory rate-limit state. */
export function _resetRateLimiter(): void {
  buckets.clear();
}
