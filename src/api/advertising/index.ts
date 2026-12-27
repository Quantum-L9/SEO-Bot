/* L9_META
 * layer: api
 * role: advertising_provider_routes
 * status: active
 */

/**
 * What Advertising-Bot may ask of SEO-Bot (ADR-0029): whether a landing page is
 * verified, and to keep one paid result. `contracts.ts` states both contracts.
 *
 * `src/api/security.ts` admits only ADVERTISING_BOT_API_KEY here. Every request also
 * names a tenant, which counts only when an operator bound it to a client.
 *
 * A failure of this server is an ordinary 5xx without an outcome. The caller must read
 * that as "no answer", never as "missing" or "rejected".
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { createModuleLogger } from "../../core/logger.js";
import {
  type LandingEvidence,
  landingEvidence,
} from "../../modules/web-vitals/landing-evidence.js";
import {
  LANDING_RELEASE_CONTRACT,
  LANDING_RELEASE_PATH,
  type LandingAnswer,
  landingQuerySchema,
  PAID_SIGNAL_CONTRACT,
  PAID_SIGNAL_PATH,
  type PaidSignal,
  paidSignalId,
  type SignalAnswer,
  signalRequestSchema,
} from "./contracts.js";
import { keepPaidSignal } from "./paid-signals.js";
import { clientOfTenant } from "./tenant.js";

const logger = createModuleLogger("api:advertising");

/** How far ahead of this server's clock a signal may be dated. */
const EMITTED_AT_MAX_AHEAD_S = 5 * 60;

const seconds = (date: Date) => Math.floor(date.getTime() / 1000);

type Rejection = Extract<SignalAnswer, { outcome: "rejected" }>["reason"];

function landingAnswer(tenantRef: string, url: string, evidence: LandingEvidence): LandingAnswer {
  const contract = LANDING_RELEASE_CONTRACT;
  if (evidence.outcome !== "found") return { contract, ...evidence };
  const { release, verdict } = evidence;
  return {
    contract,
    outcome: "found",
    release: {
      tenant_ref: tenantRef,
      url,
      release_ref: release.contractId,
      verification: verdict.verification,
      verified_at: seconds(evidence.checkedAt),
      valid_until: seconds(evidence.validUntil),
    },
    provenance: {
      released_at: seconds(new Date(release.readyAt)),
      content_digest: evidence.contentDigest,
      check_contract_version: evidence.checkContractVersion,
      checks: [...verdict.checks],
    },
  };
}

/** Why a well-formed signal is no signal, if it is none. */
function rejection(signal: PaidSignal, key: unknown): Rejection | null {
  const { window_start, window_end, emitted_at, expires_at } = signal;
  if (key !== signal.signal_id || paidSignalId(signal) !== signal.signal_id)
    return "identity_mismatch";
  if (window_start >= window_end || window_end > emitted_at || emitted_at >= expires_at)
    return "malformed";
  return null;
}

export async function registerAdvertisingRoutes(
  app: FastifyInstance,
  deps: { now?: () => Date } = {},
): Promise<void> {
  const now = deps.now ?? (() => new Date());

  const onlyAdvertisingBot = async (request: FastifyRequest, reply: FastifyReply) => {
    reply.header("Cache-Control", "no-store");
    if (request.advertisingBot !== true) return reply.status(401).send({ error: "unauthorized" });
  };
  const tenantRefused = (reply: FastifyReply, route: string) => {
    logger.warn({ route }, "Refused a tenant that is not bound to one active client");
    return reply.status(403).send({ error: "tenant not bound" });
  };

  app.get(LANDING_RELEASE_PATH, { onRequest: onlyAdvertisingBot }, async (request, reply) => {
    const query = landingQuerySchema.safeParse(request.query);
    if (!query.success)
      return reply.status(400).send({ error: "invalid request query", detail: query.error.issues });
    const { tenant_ref, url } = query.data;
    const clientId = await clientOfTenant(tenant_ref);
    if (!clientId) return tenantRefused(reply, "landing-release");

    const evidence = await landingEvidence(clientId, url, now());
    return reply
      .status(evidence.outcome === "unavailable" ? 503 : 200)
      .send(landingAnswer(tenant_ref, url, evidence));
  });

  app.post(PAID_SIGNAL_PATH, { onRequest: onlyAdvertisingBot }, async (request, reply) => {
    const reject = (reason: Rejection, detail?: string) =>
      reply.status(reason === "conflicting_payload" ? 409 : 422).send({
        contract: PAID_SIGNAL_CONTRACT,
        outcome: "rejected",
        reason,
        ...(detail ? { detail } : {}),
      } satisfies SignalAnswer);

    const body = signalRequestSchema.safeParse(request.body);
    if (!body.success) {
      // Where it is wrong, never what it said.
      return reject("malformed", body.error.issues.map(({ path }) => path.join(".")).join(", "));
    }
    const { signal } = body.data;
    const received = now();
    const refused = rejection(signal, request.headers["idempotency-key"]);
    if (refused) return reject(refused);
    // One of the two clocks is wrong. That is no fault of the signal, so it gets no outcome.
    if (signal.emitted_at > seconds(received) + EMITTED_AT_MAX_AHEAD_S)
      return reply.status(425).send({ error: "emitted_at is ahead of this server's clock" });
    const clientId = await clientOfTenant(signal.tenant_ref);
    if (!clientId) return tenantRefused(reply, "paid-signals");

    const outcome = await keepPaidSignal(clientId, signal, received);
    logger.info({ clientId, signalId: signal.signal_id, outcome }, "Paid signal");
    if (outcome !== "accepted" && outcome !== "known") return reject(outcome);
    return reply.status(outcome === "accepted" ? 201 : 200).send({
      contract: PAID_SIGNAL_CONTRACT,
      outcome,
      signal_id: signal.signal_id,
    } satisfies SignalAnswer);
  });
}
