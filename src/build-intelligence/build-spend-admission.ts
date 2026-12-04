/* L9_META
 * layer: module
 * role: build_intelligence_spend
 * status: active
 */

/**
 * Per-build spend admission and reporting for the build-intelligence API
 * (campaign 10 build economics).
 *
 * A caller admits a build with a ceiling in USD in the request header
 * `x-l9-build-ceiling-usd`; it is recorded once per (client_id, build_id) in
 * the build-intelligence spend ledger and enforced before every DeepSeek and
 * DataForSEO dispatch of that build, retries included. Every producer response
 * carries the build's spend summary in `x-l9-build-spend`, and the same
 * summary is readable at GET /api/build-intelligence/build-spend.
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { DATAFORSEO_PRICE_TABLE, DataForSeoClient } from "../services/dataforseo.js";
import { dataForSeoSpendGate } from "./provider-spend.js";
import {
  type BuildSpendSummary,
  buildSpendSummary,
  defaultSpendLedgerDir,
  setBuildCeiling,
} from "./spend-ledger.js";

export const BUILD_CEILING_HEADER = "x-l9-build-ceiling-usd";
export const BUILD_SPEND_HEADER = "x-l9-build-spend";
export const BUILD_SPEND_PATH = "/api/build-intelligence/build-spend";

const PRODUCER_PATHS = new Set([
  "/api/build-intelligence/competitive-landscape",
  "/api/build-intelligence/seo-content-blueprint",
  "/api/build-intelligence/structured-content",
]);

export interface SpendAdmissionDeps {
  dir?: string;
  now?: () => Date;
}

/** The ceiling the request carries: absent, a valid USD amount, or a malformed header. */
export function parseBuildCeiling(
  value: string | string[] | undefined,
): { usd: number | undefined } | { error: string } {
  if (value === undefined) return { usd: undefined };
  const raw = Array.isArray(value) ? value : [value];
  if (raw.length !== 1) return { error: `${BUILD_CEILING_HEADER} must appear once` };
  const text = (raw[0] ?? "").trim();
  // A decimal USD amount greater than 0 with at most 4 decimal places (CTO ANSWER Q11).
  const usd = Number(text);
  if (!/^\d+(?:\.\d{1,4})?$/.test(text) || !Number.isFinite(usd) || usd <= 0) {
    return {
      error: `${BUILD_CEILING_HEADER} must be a decimal USD amount greater than 0 with at most 4 decimal places`,
    };
  }
  return { usd };
}

/**
 * Admit the request's build ceiling. Returns a reply when the request is
 * refused (malformed header, ledger unwritable), or undefined to proceed.
 */
export function admitBuildCeiling(
  request: FastifyRequest,
  reply: FastifyReply,
  clientId: string,
  buildId: string,
  deps: SpendAdmissionDeps = {},
): FastifyReply | undefined {
  const parsed = parseBuildCeiling(request.headers[BUILD_CEILING_HEADER]);
  if ("error" in parsed)
    return reply.status(400).send({ error: "invalid build ceiling", detail: parsed.error });
  if (parsed.usd === undefined) return undefined;
  try {
    setBuildCeiling({
      dir: deps.dir ?? defaultSpendLedgerDir(),
      clientId,
      buildId,
      usd: parsed.usd,
      now: (deps.now ?? (() => new Date()))(),
    });
  } catch (error) {
    return reply.status(503).send({
      error: "SPEND_LEDGER_IO_ERROR",
      message: `build ceiling could not be recorded (${
        error instanceof Error ? error.message : String(error)
      }); nothing dispatched`,
    });
  }
  return undefined;
}

/** A DataForSEO client whose every call is reserved against this build's ceilings. */
export function spendGatedDataForSeo(
  clientId: string,
  buildId: string,
  deps: SpendAdmissionDeps = {},
): DataForSeoClient {
  return new DataForSeoClient(
    undefined,
    dataForSeoSpendGate({ clientId, buildId, dir: deps.dir, now: deps.now }),
  );
}

export type DeliveredBuildSpend = BuildSpendSummary & { price_table: string };

export function deliveredSpend(
  clientId: string,
  buildId: string,
  deps: SpendAdmissionDeps = {},
): DeliveredBuildSpend {
  return {
    ...buildSpendSummary({ dir: deps.dir ?? defaultSpendLedgerDir(), clientId, buildId }),
    price_table: DATAFORSEO_PRICE_TABLE.version,
  };
}

/** What preflight advertises, and the ceiling it was sent (validated, not stored). */
export function preflightBuildSpend(request: FastifyRequest):
  | {
      ceiling_header: string;
      summary_header: string;
      summary_path: string;
      price_table: string;
      build_ceiling_usd?: number;
    }
  | { error: string } {
  const parsed = parseBuildCeiling(request.headers[BUILD_CEILING_HEADER]);
  if ("error" in parsed) return parsed;
  return {
    ceiling_header: BUILD_CEILING_HEADER,
    summary_header: BUILD_SPEND_HEADER,
    summary_path: BUILD_SPEND_PATH,
    price_table: DATAFORSEO_PRICE_TABLE.version,
    ...(parsed.usd !== undefined ? { build_ceiling_usd: parsed.usd } : {}),
  };
}

function identity(request: FastifyRequest): { clientId: string; buildId: string } | undefined {
  const body = request.body as { client_id?: unknown; build_id?: unknown } | undefined;
  const clientId = body?.client_id;
  const buildId = body?.build_id;
  if (typeof clientId !== "string" || typeof buildId !== "string" || !clientId || !buildId) {
    return undefined;
  }
  return { clientId, buildId };
}

/**
 * The summary header on every producer response, success or failure, and the
 * GET read surface. Best effort: an unreadable ledger never fails a response.
 */
export function registerBuildSpendReporting(
  app: FastifyInstance,
  deps: SpendAdmissionDeps = {},
): void {
  app.addHook("onSend", (request, reply, payload, done) => {
    const route = request.routeOptions?.url ?? "";
    const id = identity(request);
    if (!PRODUCER_PATHS.has(route) || reply.statusCode === 400 || !id) {
      done(null, payload);
      return;
    }
    try {
      reply.header(
        BUILD_SPEND_HEADER,
        JSON.stringify(deliveredSpend(id.clientId, id.buildId, deps)),
      );
    } catch {
      // No summary rather than a failed response.
    }
    done(null, payload);
  });

  app.get(BUILD_SPEND_PATH, (request, reply) => {
    const query = request.query as { client_id?: string; build_id?: string };
    const clientId = query.client_id?.trim();
    const buildId = query.build_id?.trim();
    if (!clientId || !buildId) {
      return reply.status(400).send({ error: "client_id and build_id are required" });
    }
    try {
      return reply.status(200).send(deliveredSpend(clientId, buildId, deps));
    } catch (error) {
      return reply.status(503).send({
        error: "SPEND_LEDGER_IO_ERROR",
        message: error instanceof Error ? error.message : String(error),
      });
    }
  });
}
