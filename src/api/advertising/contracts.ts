/* L9_META
 * layer: api
 * role: advertising_provider_contracts
 * status: active
 */

/**
 * The two contracts SEO-Bot offers to Advertising-Bot (ADR-0029). The routes validate
 * with these schemas, and `contracts/advertising/*.json` is written from them
 * (`scripts/contracts/advertising.ts`), so what is published is what runs.
 *
 * A changed file is a changed contract. Within 1.0 nothing a caller relies on may
 * change; anything else needs a new version under a new path.
 */

import { createHash } from "node:crypto";
import { z } from "zod";

export const LANDING_RELEASE_CONTRACT = "urn:l9:seo-bot:landing_release:1.0";
export const PAID_SIGNAL_CONTRACT = "urn:l9:seo-bot:paid_signal:1.0";

export const LANDING_RELEASE_PATH = "/api/advertising/v1/landing-release";
export const PAID_SIGNAL_PATH = "/api/advertising/v1/paid-signals";

// ─── Values both contracts use ──────────────────────────────────────────────

/** A name one of the two systems gave. Its content is never interpreted. */
const reference = z
  .string()
  .min(1)
  .max(255)
  .regex(/^[^\p{Cc}\p{Cs}]+$/u, "holds a control character");
export const tenantRefSchema = reference;

/** Seconds since 1970-01-01T00:00:00Z, until the year 9999. */
const moment = z.number().int().min(0).max(253_402_300_799);
const count = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const sha256Hex = z.string().regex(/^[0-9a-f]{64}$/);

// ─── Landing release ────────────────────────────────────────────────────────

export const landingQuerySchema = z.strictObject({
  tenant_ref: tenantRefSchema,
  url: z.string().min(1).max(2048),
});

export const landingAnswerSchema = z.discriminatedUnion("outcome", [
  z.strictObject({
    contract: z.literal(LANDING_RELEASE_CONTRACT),
    outcome: z.literal("found"),
    release: z.strictObject({
      tenant_ref: tenantRefSchema,
      /** As asked. */
      url: z.string(),
      /** The contract id of the Website-Bot handoff that released the page. */
      release_ref: z.string(),
      verification: z.enum(["pass", "fail", "not_run"]),
      verified_at: moment,
      valid_until: moment,
    }),
    provenance: z.strictObject({
      released_at: moment,
      /** Website-Bot's digest of the page in that release (l9.route-content-digest/v1). */
      content_digest: sha256Hex,
      check_contract_version: z.string(),
      /** The checks behind a verification that is not "pass". */
      checks: z.array(z.string()),
    }),
  }),
  z.strictObject({
    contract: z.literal(LANDING_RELEASE_CONTRACT),
    outcome: z.literal("missing"),
    reason: z.enum(["no_release", "release_withdrawn", "page_not_in_release", "not_verified"]),
  }),
  z.strictObject({
    contract: z.literal(LANDING_RELEASE_CONTRACT),
    outcome: z.literal("unavailable"),
    reason: z.literal("verification_pending"),
  }),
]);
export type LandingAnswer = z.infer<typeof landingAnswerSchema>;

// ─── Paid signal ────────────────────────────────────────────────────────────

/** Advertising-Bot's PaidSignal, unchanged (urn:l9:advertising-bot:DeriveSignals:2.0). */
export const paidSignalSchema = z.strictObject({
  signal_id: z.string().regex(/^sha256:[0-9a-f]{64}$/),
  tenant_ref: tenantRefSchema,
  destination: z.literal("seo_bot"),
  observation_ref: reference,
  operation_id: reference,
  topic_ref: reference,
  clicks: count,
  conversions: count,
  conversion_evidence: z.enum(["site_event", "business_verified"]),
  window_start: moment,
  window_end: moment,
  emitted_at: moment,
  expires_at: moment,
});
export type PaidSignal = z.infer<typeof paidSignalSchema>;

export const signalRequestSchema = z.strictObject({
  contract: z.literal(PAID_SIGNAL_CONTRACT),
  signal: paidSignalSchema,
});

export const signalAnswerSchema = z.discriminatedUnion("outcome", [
  z.strictObject({
    contract: z.literal(PAID_SIGNAL_CONTRACT),
    outcome: z.enum(["accepted", "known"]),
    signal_id: z.string(),
  }),
  z.strictObject({
    contract: z.literal(PAID_SIGNAL_CONTRACT),
    outcome: z.literal("rejected"),
    reason: z.enum(["malformed", "identity_mismatch", "conflicting_payload", "expired"]),
    detail: z.string().optional(),
  }),
]);
export type SignalAnswer = z.infer<typeof signalAnswerSchema>;

/**
 * The id Advertising-Bot gives a signal: SHA-256 over the RFC 8785 form of these three
 * members, which for strings is JSON with sorted keys.
 */
export function paidSignalId(
  signal: Pick<PaidSignal, "tenant_ref" | "destination" | "observation_ref">,
): string {
  const { destination, observation_ref, tenant_ref } = signal;
  const text = JSON.stringify({ destination, observation_ref, tenant_ref });
  return `sha256:${createHash("sha256").update(text).digest("hex")}`;
}

// ─── The published documents ────────────────────────────────────────────────

const jsonSchema = (schema: z.ZodType) => z.toJSONSchema(schema, { io: "input" });

const SECURITY = {
  scheme: "bearer",
  credential: "ADVERTISING_BOT_API_KEY",
  rules: [
    "The credential opens the two advertising routes and no other. No other SEO-Bot credential opens them.",
    "It names the caller, not the tenant. A tenant_ref counts only when a SEO-Bot operator bound it to exactly one active client.",
    "An unknown, unbound or ambiguous tenant_ref is answered 403 in one form, which says nothing about the client.",
    "HTTPS only.",
  ],
};

const NO_ANSWER =
  "Every other response, a response without this contract's body, a timeout and a broken connection";

export const CONTRACT_DOCUMENTS = {
  "landing_release.v1.json": {
    contract: LANDING_RELEASE_CONTRACT,
    provider: "Quantum-L9/SEO-Bot",
    purpose:
      "What SEO-Bot verified about one page of a client's current production release. A read: it changes nothing.",
    http: { method: "GET", path: LANDING_RELEASE_PATH, parameters_in: "query" },
    security: SECURITY,
    request: jsonSchema(landingQuerySchema),
    answer: jsonSchema(landingAnswerSchema),
    status: { found: 200, missing: 200, unavailable: 503 },
    rules: [
      "A response is evidence only when its body has this contract and outcome found. The HTTP status alone never is.",
      "The page is verified when verification is pass and verified_at <= now < valid_until. SEO-Bot returns an expired verdict with its own dates and does not renew it.",
      "url is https, without login, query or fragment, and names one page of the release on the client's production origin. Anything else is missing with page_not_in_release. It is returned as asked.",
      "The address is the one the site's own sitemap names, closing slash included. Another spelling of a released page is missing with not_verified.",
      "release_ref names the production release SEO-Bot has on record as current. A verdict of an earlier or withdrawn release is never returned.",
      "verified_at is the start of the check. A check runs after each production release and every 12 hours; a verdict is valid for 26 hours.",
      "fail and not_run name their checks in provenance.checks. The verdict covers every check of Website-Bot's discoverability contract that names the page, and the transport checks of its origin. robots.txt and sitemap files as such are not in it.",
      "unavailable with verification_pending: the release was recorded less than two hours ago and no check has decided the page. After that the answer is found with not_run, or missing with not_verified.",
      "Not covered: that the live page is byte for byte the released one. The check reads the live page while release_ref is on record as current; content_digest is Website-Bot's own and is passed on, not recomputed.",
    ],
    consumer_mapping: {
      port: "urn:l9:advertising-bot-service:port:evidence:1.0",
      landing_release: {
        found: "found{release}",
        missing: "missing",
        unavailable: "unavailable",
        [NO_ANSWER]: "unavailable",
      },
      landing_now: {
        found: "known{release}",
        missing: "known{}",
        unavailable: "unavailable",
        [NO_ANSWER]: "unavailable",
      },
    },
  },
  "paid_signal.v1.json": {
    contract: PAID_SIGNAL_CONTRACT,
    provider: "Quantum-L9/SEO-Bot",
    purpose:
      "Keep one paid-advertising result as evidence. Keeping it authorizes nothing: no website change, no spending, no message.",
    http: {
      method: "POST",
      path: PAID_SIGNAL_PATH,
      parameters_in: "json body",
      headers: { "Idempotency-Key": "signal.signal_id" },
    },
    security: SECURITY,
    request: jsonSchema(signalRequestSchema),
    answer: jsonSchema(signalAnswerSchema),
    status: { accepted: 201, known: 200, rejected: [409, 422] },
    identity: {
      field: "signal.signal_id",
      derivation:
        "'sha256:' + hex(SHA-256(RFC 8785 JSON of {destination, observation_ref, tenant_ref}))",
    },
    rules: [
      "accepted is answered only after the signal is committed.",
      "The same signal again is known and changes nothing, also after it expired and also when two arrive at once.",
      "Different content under a signal_id already kept is rejected with conflicting_payload (409). What was kept stays.",
      "window_start < window_end <= emitted_at < expires_at.",
      "A signal dated more than five minutes ahead of SEO-Bot's clock gets 425 without an outcome: nothing is kept, and the same signal is accepted once its time has come.",
      "rejected is final: the same signal will be rejected again. Nothing was kept.",
      "Every other response leaves it open whether the signal was kept. Send the same signal again; its id makes that safe.",
      "topic_ref is kept as given. The sender guarantees that it is never text a visitor typed.",
    ],
    consumer_mapping: {
      port: "urn:l9:advertising-bot-service:port:seo_bot:1.0",
      deliver_signal: {
        accepted: "accepted",
        known: "known",
        rejected: "rejected_for_good",
        [NO_ANSWER]: "unanswered",
      },
    },
  },
} as const;
