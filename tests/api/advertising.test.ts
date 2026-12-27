/* L9_META
 * layer: test
 * role: api_contract_test
 * status: active
 */

/**
 * ADR-0029: who may call the advertising routes, and what they answer. The security hook
 * and the routes are real; the database reads are doubles. The statements themselves run in
 * `tests/live/advertising.live.test.ts`.
 */

import { readFileSync } from "node:fs";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const KEYS = {
  ADVERTISING_BOT_API_KEY: "advertising-key",
  OPERATOR_API_KEY: "operator-key",
  SEO_BOT_API_KEY: "website-bot-key",
  REPORTING_AGENT_API_KEY: "reporting-key",
};
const cfg = vi.hoisted(() => ({ current: {} as Record<string, string | undefined> }));
const db = vi.hoisted(() => ({ tenant: vi.fn(), evidence: vi.fn(), keep: vi.fn() }));
const log = vi.hoisted(() => ({ info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }));
vi.mock("../../src/core/config.js", () => ({ getConfig: () => cfg.current }));
vi.mock("../../src/core/logger.js", () => ({ createModuleLogger: () => log }));
vi.mock("../../src/api/advertising/tenant.js", () => ({ clientOfTenant: db.tenant }));
vi.mock("../../src/api/advertising/paid-signals.js", () => ({ keepPaidSignal: db.keep }));
vi.mock("../../src/modules/web-vitals/landing-evidence.js", () => ({
  landingEvidence: db.evidence,
}));

import {
  CONTRACT_DOCUMENTS,
  LANDING_RELEASE_CONTRACT,
  LANDING_RELEASE_PATH,
  landingAnswerSchema,
  PAID_SIGNAL_CONTRACT,
  PAID_SIGNAL_PATH,
  type PaidSignal,
  paidSignalId,
  signalAnswerSchema,
} from "../../src/api/advertising/contracts.js";
import { registerAdvertisingRoutes } from "../../src/api/advertising/index.js";
import { _resetRateLimiter, registerApiSecurity } from "../../src/api/security.js";

const NOW = 1_798_000_000;
const URL_ASKED = "https://site.example/offer";
const LANDING = `${LANDING_RELEASE_PATH}?tenant_ref=t1&url=${encodeURIComponent(URL_ASKED)}`;

function signal(changes: Partial<PaidSignal> = {}): PaidSignal {
  const base = {
    tenant_ref: "t1",
    destination: "seo_bot" as const,
    observation_ref: "obs-1",
    operation_id: "op-1",
    topic_ref: "topic-1",
    clicks: 120,
    conversions: 4,
    conversion_evidence: "site_event" as const,
    window_start: NOW - 7200,
    window_end: NOW - 3600,
    emitted_at: NOW - 60,
    expires_at: NOW + 86_400,
    ...changes,
  };
  return { signal_id: changes.signal_id ?? paidSignalId(base), ...base };
}

let app: FastifyInstance;
const bearer = (key: string) => ({ authorization: `Bearer ${key}` });
const get = (url = LANDING, headers: object = bearer(KEYS.ADVERTISING_BOT_API_KEY)) =>
  app.inject({ method: "GET", url, headers: { ...headers } });
const post = (
  body: unknown,
  headers: Record<string, string> = {},
  key = KEYS.ADVERTISING_BOT_API_KEY,
) =>
  app.inject({
    method: "POST",
    url: PAID_SIGNAL_PATH,
    payload: body as object,
    headers: {
      ...bearer(key),
      "idempotency-key": (body as { signal?: PaidSignal }).signal?.signal_id ?? "none",
      ...headers,
    },
  });
const send = (s: object, headers?: Record<string, string>) =>
  post({ contract: PAID_SIGNAL_CONTRACT, signal: s }, headers);

beforeEach(async () => {
  _resetRateLimiter();
  vi.clearAllMocks();
  cfg.current = { ...KEYS };
  db.tenant.mockImplementation(async (tenant: string) => (tenant === "t1" ? "client-1" : null));
  db.evidence.mockResolvedValue({ outcome: "missing", reason: "no_release" });
  db.keep.mockResolvedValue("accepted");
  app = Fastify();
  registerApiSecurity(app);
  app.get("/api/clients", async () => ({ clients: [] }));
  app.get("/api/reporting/views", async () => ({}));
  app.get("/api/build-intelligence/x", async () => ({}));
  await registerAdvertisingRoutes(app, { now: () => new Date(NOW * 1000) });
});
afterEach(() => app.close());

describe("who may call", () => {
  it("only the Advertising-Bot key, as a Bearer token", async () => {
    expect((await get()).statusCode).toBe(200);
    expect((await send(signal())).statusCode).toBe(201);
    vi.clearAllMocks();

    const basic = Buffer.from(`x:${KEYS.ADVERTISING_BOT_API_KEY}`).toString("base64");
    const refused = [
      {},
      { authorization: `Basic ${basic}` },
      bearer("wrong"),
      bearer(KEYS.OPERATOR_API_KEY),
      bearer(KEYS.SEO_BOT_API_KEY),
      bearer(KEYS.REPORTING_AGENT_API_KEY),
    ];
    for (const headers of refused) {
      expect((await get(LANDING, headers)).statusCode).toBe(401);
      const posted = await app.inject({
        method: "POST",
        url: PAID_SIGNAL_PATH,
        payload: { contract: PAID_SIGNAL_CONTRACT, signal: signal() },
        headers: { ...headers },
      });
      expect(posted.statusCode).toBe(401);
      expect(posted.json()).not.toHaveProperty("outcome");
    }
    expect(db.tenant).not.toHaveBeenCalled();
    expect(db.keep).not.toHaveBeenCalled();
  });

  it("nobody while the key is not set", async () => {
    cfg.current = { ...KEYS, ADVERTISING_BOT_API_KEY: undefined };
    for (const key of Object.values(KEYS))
      expect((await get(LANDING, bearer(key))).statusCode).toBe(401);
  });

  it("not another caller through a path the hook reads as another surface", async () => {
    const disguised = LANDING.replace("advertising", "%61dvertising");
    expect((await get(disguised, bearer(KEYS.OPERATOR_API_KEY))).statusCode).toBe(401);
    expect((await get(disguised)).statusCode).toBe(401);
    expect(db.evidence).not.toHaveBeenCalled();
  });

  it("and that key opens nothing else", async () => {
    for (const url of ["/api/clients", "/api/reporting/views", "/api/build-intelligence/x"])
      expect((await get(url)).statusCode).toBe(401);
  });

  it("only for a bound tenant, with one answer whatever the reason", async () => {
    const landing = await get(LANDING.replace("t1", "t2"));
    const other = signal({ tenant_ref: "t2" });
    const posted = await send(other);
    for (const res of [landing, posted]) {
      expect(res.statusCode).toBe(403);
      expect(res.json()).toEqual({ error: "tenant not bound" });
    }
    expect(db.evidence).not.toHaveBeenCalled();
    expect(db.keep).not.toHaveBeenCalled();
  });
});

describe("the landing release", () => {
  it("answers a verified page with exactly what the contract states", async () => {
    db.evidence.mockResolvedValue({
      outcome: "found",
      release: { contractId: "c:build:1", readyAt: new Date((NOW - 900) * 1000).toISOString() },
      contentDigest: "d".repeat(64),
      verdict: { url: URL_ASKED, verification: "pass", checks: [] },
      checkedAt: new Date((NOW - 600) * 1000),
      validUntil: new Date((NOW + 3600) * 1000),
      checkContractVersion: "1.3.0",
    });
    const res = await get();
    expect(db.evidence).toHaveBeenCalledWith("client-1", URL_ASKED, new Date(NOW * 1000));
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(landingAnswerSchema.parse(res.json())).toEqual({
      contract: LANDING_RELEASE_CONTRACT,
      outcome: "found",
      release: {
        tenant_ref: "t1",
        url: URL_ASKED,
        release_ref: "c:build:1",
        verification: "pass",
        verified_at: NOW - 600,
        valid_until: NOW + 3600,
      },
      provenance: {
        released_at: NOW - 900,
        content_digest: "d".repeat(64),
        check_contract_version: "1.3.0",
        checks: [],
      },
    });
  });

  it("tells missing, unavailable and a failure of its own apart", async () => {
    const missing = await get();
    expect(missing.statusCode).toBe(200);
    expect(landingAnswerSchema.parse(missing.json()).outcome).toBe("missing");

    db.evidence.mockResolvedValue({ outcome: "unavailable", reason: "verification_pending" });
    const pending = await get();
    expect(pending.statusCode).toBe(503);
    expect(landingAnswerSchema.parse(pending.json()).outcome).toBe("unavailable");

    db.evidence.mockRejectedValue(new Error("connection lost"));
    const failed = await get();
    expect(failed.statusCode).toBe(500);
    expect(landingAnswerSchema.safeParse(failed.json()).success).toBe(false);
  });

  it("refuses a query it does not know, without an outcome", async () => {
    for (const url of [
      `${LANDING_RELEASE_PATH}?tenant_ref=t1`,
      `${LANDING}&tenant_ref=t2`,
      `${LANDING}&client_id=client-2`,
    ]) {
      const res = await get(url);
      expect(res.statusCode).toBe(400);
      expect(res.json()).not.toHaveProperty("outcome");
    }
  });
});

describe("the paid signal", () => {
  it("is accepted once and known afterwards", async () => {
    const s = signal();
    expect((await send(s)).json()).toEqual({
      contract: PAID_SIGNAL_CONTRACT,
      outcome: "accepted",
      signal_id: s.signal_id,
    });
    expect(db.keep).toHaveBeenCalledWith("client-1", s, new Date(NOW * 1000));
    db.keep.mockResolvedValue("known");
    const again = await send(s);
    expect(again.statusCode).toBe(200);
    expect(signalAnswerSchema.parse(again.json()).outcome).toBe("known");
  });

  it("is rejected for good when other content is kept under its id, or when it is too late", async () => {
    db.keep.mockResolvedValue("conflicting_payload");
    const conflict = await send(signal());
    expect(conflict.statusCode).toBe(409);
    expect(signalAnswerSchema.parse(conflict.json())).toMatchObject({
      outcome: "rejected",
      reason: "conflicting_payload",
    });
    db.keep.mockResolvedValue("expired");
    expect((await send(signal())).json()).toMatchObject({ outcome: "rejected", reason: "expired" });
  });

  it.each<[string, string, object]>([
    ["malformed", "a missing member", { clicks: undefined }],
    ["malformed", "a negative count", { conversions: -1 }],
    ["malformed", "a fraction", { clicks: 1.5 }],
    ["malformed", "text for a number", { clicks: "12" }],
    [
      "malformed",
      "evidence the platform reported itself",
      { conversion_evidence: "platform_reported" },
    ],
    ["malformed", "another destination", { destination: "website_bot" }],
    ["malformed", "a member nobody knows", { spend_minor: 5 }],
    ["malformed", "a NUL byte", { topic_ref: "a\u0000b" }],
    ["malformed", "an empty window", { window_start: NOW - 3600 }],
    ["malformed", "a window after it was sent", { window_end: NOW - 1 }],
    ["malformed", "an end before it was sent", { expires_at: NOW - 60 }],
    [
      "identity_mismatch",
      "another observation under its id",
      { signal_id: `sha256:${"0".repeat(64)}` },
    ],
  ])("is rejected for good as %s: %s", async (reason, _name, changes) => {
    const res = await send(signal(changes as Partial<PaidSignal>));
    expect(res.statusCode).toBe(422);
    expect(signalAnswerSchema.parse(res.json())).toMatchObject({ outcome: "rejected", reason });
    expect(db.keep).not.toHaveBeenCalled();
  });

  it("gets no outcome when it is dated ahead of the clock, and is accepted when its time has come", async () => {
    const s = signal({ emitted_at: NOW + 301 });
    const early = await send(s);
    expect(early.statusCode).toBe(425);
    expect(early.json()).not.toHaveProperty("outcome");
    expect(db.keep).not.toHaveBeenCalled();
    expect((await send(signal({ emitted_at: NOW + 300 }))).statusCode).toBe(201);
  });

  it("cannot be moved to another tenant by changing the tenant alone", async () => {
    const res = await send({ ...signal({ tenant_ref: "t2" }), tenant_ref: "t1" });
    expect(res.json()).toMatchObject({ outcome: "rejected", reason: "identity_mismatch" });
  });

  it("needs its id as the idempotency key", async () => {
    const res = await send(signal(), { "idempotency-key": "another" });
    expect(res.json()).toMatchObject({ outcome: "rejected", reason: "identity_mismatch" });
  });

  it("has no outcome when storing failed, so the caller sends it again", async () => {
    db.keep.mockRejectedValue(new Error("terminated"));
    const res = await send(signal());
    expect(res.statusCode).toBe(500);
    expect(signalAnswerSchema.safeParse(res.json()).success).toBe(false);
  });

  it("does not repeat a refused body in the answer or the log", async () => {
    const res = await send(signal({ topic_ref: "jane@visitor.example\u0000" }));
    await get(LANDING.replace("t1", "secret-tenant"), bearer("leaked-key"));
    const written = res.body + JSON.stringify(Object.values(log).map((f) => f.mock.calls));
    for (const text of ["jane@visitor", "leaked-key", KEYS.ADVERTISING_BOT_API_KEY])
      expect(written).not.toContain(text);
  });
});

describe("the published contracts", () => {
  it.each(Object.entries(CONTRACT_DOCUMENTS))("%s is what the routes run", (name, document) => {
    const file = readFileSync(new URL(`../../contracts/advertising/${name}`, import.meta.url));
    // Different? Run scripts/contracts/advertising.ts, and see the head of contracts.ts first.
    expect(JSON.parse(file.toString())).toEqual(JSON.parse(JSON.stringify(document)));
  });

  it("give a signal the id Advertising-Bot gives it", () => {
    // Made by the compiled core of l9-wip 33f827d (behavior_derive_signals).
    expect(
      paidSignalId({ tenant_ref: "t1", destination: "seo_bot", observation_ref: "obs-é-1" }),
    ).toBe("sha256:c3c097d689046d7a6032e4a9fed83c5b685f3cffc18d365380647a8673483087");
  });
});
