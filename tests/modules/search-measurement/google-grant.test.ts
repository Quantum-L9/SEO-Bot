/* L9_META
 * layer: test
 * role: module_unit_test
 * status: active
 */

/** ADR-0030: what a consent link carries, what is accepted, how the token is kept and renewed. */

import { describe, expect, it, vi } from "vitest";
import {
  ALERT_EVERY_DAYS,
  acceptConsent,
  consentUrl,
  type GrantStore,
  LINK_DAYS,
  linkOfState,
  oauthClientOf,
  openToken,
  renewAccess,
  type SearchConsoleGrant,
  sealToken,
  watchConsent,
} from "../../../src/modules/search-measurement/google-grant.js";
import {
  SearchConsoleError,
  type SearchConsoleFailure,
} from "../../../src/modules/search-measurement/search-console.js";

const CLIENT = {
  id: "fixture-client.apps.example",
  secret: "fixture-oauth-client-secret",
  redirectUrl: "https://bot.example/google/search-console/consent",
};
const A = "00000000-0000-4000-8000-00000000000a";
const B = "00000000-0000-4000-8000-00000000000b";
const READ = "https://www.googleapis.com/auth/webmasters.readonly";
const REFRESH = "fixture-refresh-token";
const DAY = 86_400_000;
const NOW = new Date("2027-01-02T12:00:00Z");
const later = (days: number) => new Date(NOW.getTime() + days * DAY);

/** The rules of DrizzleGrantStore in memory; the statements run in tests/live. */
class MemoryGrants implements GrantStore {
  rows = new Map<string, { sealedRefreshToken: string; grantedAt: Date; alertedAt?: Date }>();
  find = async (id: string) => this.rows.get(id) ?? null;
  save = async (input: Parameters<GrantStore["save"]>[0]) => {
    const row = this.rows.get(input.clientId);
    if (row && row.grantedAt >= input.linkIssuedAt) return false;
    const { sealedRefreshToken, at: grantedAt } = input;
    this.rows.set(input.clientId, { sealedRefreshToken, grantedAt });
    return true;
  };
  private same = (id: string, grant: SearchConsoleGrant) => {
    const row = this.rows.get(id);
    return row?.sealedRefreshToken === grant.sealedRefreshToken ? row : undefined;
  };
  worked = async (id: string, grant: SearchConsoleGrant) => {
    const row = this.same(id, grant);
    if (row) row.alertedAt = undefined;
  };
  refused = async (id: string, grant: SearchConsoleGrant, at: Date) => {
    const row = this.same(id, grant);
    if (!row || (row.alertedAt && at.getTime() - row.alertedAt.getTime() < ALERT_EVERY_DAYS * DAY))
      return false;
    row.alertedAt = at;
    return true;
  };
}

/** Google: the token endpoint's answer, then the property's. */
const google = (token: [number, unknown], site: [number, unknown] = [200, {}]) =>
  vi.fn(async (url: string, _init: RequestInit) => {
    const [status, body] = url.endsWith("/token") ? token : site;
    return Response.json(body, { status });
  });
const GRANTED = { access_token: "fixture-access", refresh_token: REFRESH, scope: READ };
const OWNER: [number, unknown] = [200, { permissionLevel: "siteOwner" }];

const accept = (send: ReturnType<typeof google>, store = new MemoryGrants(), issuedAt = NOW) =>
  acceptConsent({
    client: CLIENT,
    link: { clientId: A, issuedAt },
    property: "sc-domain:site.example",
    code: "fixture-code",
    store,
    send,
    now: new Date(issuedAt.getTime() + 60_000),
  });

describe("the consent link", () => {
  const url = new URL(consentUrl(CLIENT, A, NOW));
  const state = url.searchParams.get("state") ?? "";

  it("asks for lasting access to read Search Console, and for nothing else", () => {
    expect(url.origin).toBe("https://accounts.google.com");
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      scope: READ,
      access_type: "offline",
      prompt: "consent",
      redirect_uri: CLIENT.redirectUrl,
    });
    expect(url.searchParams.has("include_granted_scopes")).toBe(false);
    expect(url.toString()).not.toContain(CLIENT.secret);
  });

  it("names its client until it expires, and no other after a change", () => {
    expect(linkOfState(CLIENT, state, later(LINK_DAYS - 1))).toEqual({
      clientId: A,
      issuedAt: NOW,
    });
    expect(linkOfState(CLIENT, state, later(LINK_DAYS))).toBeNull();
    const [, issued, signature] = state.split(".");
    for (const forged of [
      `${B}.${issued}.${signature}`,
      `${A}.${Number(issued) + 999}.${signature}`,
      `${A}.${issued}.`,
      `${state}.x`,
      "",
    ])
      expect(linkOfState(CLIENT, forged, NOW)).toBeNull();
    expect(linkOfState({ ...CLIENT, secret: "another-oauth-secret" }, state, NOW)).toBeNull();
  });
});

describe("the stored token", () => {
  it("opens for its own client and with this server's secret only", () => {
    const sealed = sealToken(CLIENT, A, REFRESH);
    expect(sealed).not.toContain(REFRESH);
    expect(sealToken(CLIENT, A, REFRESH)).not.toBe(sealed);
    expect(openToken(CLIENT, A, sealed)).toBe(REFRESH);
    expect(openToken(CLIENT, B, sealed)).toBeNull();
    expect(openToken({ ...CLIENT, secret: "another-oauth-secret" }, A, sealed)).toBeNull();
    for (const broken of ["", "v1.", sealed.slice(0, -3), sealed.replace("v1.", "v2.")])
      expect(openToken(CLIENT, A, broken)).toBeNull();
  });
});

describe("accepting a consent", () => {
  it("keeps it when its user can see the client's property", async () => {
    const store = new MemoryGrants();
    const send = google([200, GRANTED], OWNER);
    expect(await accept(send, store)).toEqual({ connected: true });
    expect(openToken(CLIENT, A, store.rows.get(A)?.sealedRefreshToken ?? "")).toBe(REFRESH);
    expect(send.mock.calls[1]?.[0]).toBe(
      "https://www.googleapis.com/webmasters/v3/sites/sc-domain%3Asite.example",
    );
  });

  it.each([
    ["other_scope", [200, { ...GRANTED, scope: `${READ} openid` }], OWNER],
    ["other_scope", [200, { ...GRANTED, scope: READ.replace(".readonly", "") }], OWNER],
    ["no_lasting_access", [200, { ...GRANTED, refresh_token: undefined }], OWNER],
    [
      "property_not_visible",
      [200, GRANTED],
      [403, { error: { errors: [{ reason: "forbidden" }] } }],
    ],
    ["property_not_visible", [200, GRANTED], [404, {}]],
    ["property_not_visible", [200, GRANTED], [200, { permissionLevel: "siteUnverifiedUser" }]],
  ] as const)("refuses %s and keeps nothing", async (reason, token, site) => {
    const store = new MemoryGrants();
    const send = google([...token], [...site]);
    expect(await accept(send, store)).toEqual({ connected: false, reason });
    expect(store.rows.size).toBe(0);
  });

  it("works once: a link that is older than the consent in use changes nothing", async () => {
    const store = new MemoryGrants();
    expect(await accept(google([200, GRANTED], OWNER), store)).toEqual({ connected: true });
    const first = store.rows.get(A);
    expect(await accept(google([200, GRANTED], OWNER), store)).toEqual({
      connected: false,
      reason: "link_used",
    });
    expect(store.rows.get(A)).toBe(first);
    expect(await accept(google([200, GRANTED], OWNER), store, later(1))).toEqual({
      connected: true,
    });
  });

  it.each([
    ["a fault at Google", [200, GRANTED], [503, {}], "unavailable"],
    [
      "a quota",
      [200, GRANTED],
      [403, { error: { errors: [{ reason: "quotaExceeded" }] } }],
      "rate_limited",
    ],
    [
      "an API that is off in the project",
      [200, GRANTED],
      [403, { error: { errors: [{ reason: "accessNotConfigured" }] } }],
      "not_configured",
    ],
    ["a wrong secret of this server", [401, { error: "invalid_client" }], OWNER, "not_configured"],
    ["a code that was used", [400, { error: "invalid_grant" }], OWNER, "unauthorized"],
  ] as const)("does not blame the user for %s, and keeps the grant there was", async (...row) => {
    const [, token, site, code] = row;
    const store = new MemoryGrants();
    await store.save({
      clientId: A,
      sealedRefreshToken: "earlier",
      linkIssuedAt: NOW,
      at: later(-1),
    });
    await expect(accept(google([...token], [...site]), store)).rejects.toMatchObject({ code });
    expect(store.rows.get(A)?.sealedRefreshToken).toBe("earlier");
  });
});

describe("renewing", () => {
  const grant = { sealedRefreshToken: sealToken(CLIENT, A, REFRESH) };
  const renew = (send: ReturnType<typeof google>, client = CLIENT) =>
    renewAccess(client, A, grant, send);

  it("gets new access by itself, without a person", async () => {
    const send = google([200, { access_token: "fixture-access" }]);
    expect(await renew(send)).toEqual({ authorization: "Bearer fixture-access" });
    const sent = new URLSearchParams(String(send.mock.calls[0]?.[1].body));
    expect(sent.get("grant_type")).toBe("refresh_token");
    expect(sent.get("refresh_token")).toBe(REFRESH);
  });

  it.each([
    [400, { error: "invalid_grant", error_description: REFRESH }, "unauthorized"],
    [400, { error: "admin_policy_enforced" }, "unauthorized"],
    [401, { error: "invalid_client" }, "not_configured"],
    [403, "blocked by a proxy", "not_configured"],
    [429, {}, "unavailable"],
    [503, {}, "unavailable"],
  ] as const)("reads HTTP %i %j as %s, and repeats nothing of it", async (status, body, code) => {
    const error = await renew(google([status, body])).catch((e: unknown) => e);
    expect(error).toMatchObject({ code });
    expect(String(error)).not.toContain(REFRESH);
  });

  it("reads a lost connection as passing, and names a changed secret without asking Google", async () => {
    const lost = vi.fn(async () => Promise.reject(new TypeError("fetch failed")));
    await expect(renew(lost)).rejects.toMatchObject({ code: "unavailable" });
    const send = google([200, {}]);
    await expect(renew(send, { ...CLIENT, secret: "another-oauth-secret" })).rejects.toThrow(
      /secret was changed/,
    );
    expect(send).not.toHaveBeenCalled();
  });
});

describe("watching a consent", () => {
  const ASKED = {
    property: "sc-domain:site.example",
    startDate: "2027-01-01",
    endDate: "2027-01-01",
    dimension: "date",
  } as const;
  const setup = async () => {
    const store = new MemoryGrants();
    const give = (at: Date) =>
      store.save({
        clientId: A,
        sealedRefreshToken: sealToken(CLIENT, A, REFRESH),
        linkIssuedAt: at,
        at,
      });
    await give(NOW);
    const alert = vi.fn(async () => {});
    /** One run that ends with `outcome`, by the grant that is stored when it begins. */
    const begin = async (at: Date) => {
      const grant = (await store.find(A)) as SearchConsoleGrant;
      return (outcome: SearchConsoleFailure | "ok") =>
        watchConsent(
          {
            query: async () => {
              if (outcome !== "ok") throw new SearchConsoleError(outcome, "fixture");
              return [];
            },
          },
          { clientId: A, grant: { ...grant }, store, now: () => at, alert },
        )
          .query(ASKED)
          .catch((error: unknown) => (error as SearchConsoleError).code);
    };
    return { give, alert, begin };
  };

  it("alerts when the consent or the property is lost, and again each week", async () => {
    for (const code of ["unauthorized", "forbidden"] as const) {
      const { alert, begin } = await setup();
      for (const day of [0, 1, 6]) expect(await (await begin(later(day)))(code)).toBe(code);
      expect(alert).toHaveBeenCalledTimes(1);
      await (await begin(later(7)))(code);
      expect(alert).toHaveBeenCalledTimes(2);
      await (await begin(later(8)))("ok");
      await (await begin(later(9)))(code);
      expect(alert).toHaveBeenCalledTimes(3);
    }
  });

  it("asks for no new consent when none would help", async () => {
    const { alert, begin } = await setup();
    const run = await begin(NOW);
    for (const code of ["unavailable", "rate_limited", "not_configured", "ok"] as const)
      await run(code);
    expect(alert).not.toHaveBeenCalled();
  });

  it("does not hold an old consent's end against the new one", async () => {
    const { give, alert, begin } = await setup();
    const slow = await begin(later(1));
    await give(later(1));
    expect(await slow("unauthorized")).toBe("unauthorized");
    expect(alert).not.toHaveBeenCalled();
  });
});

describe("the OAuth client", () => {
  it("is there only when all three settings are", () => {
    const all = {
      GOOGLE_OAUTH_CLIENT_ID: CLIENT.id,
      GOOGLE_OAUTH_CLIENT_SECRET: CLIENT.secret,
      GOOGLE_OAUTH_REDIRECT_URL: CLIENT.redirectUrl,
    };
    expect(oauthClientOf(all)).toEqual(CLIENT);
    const unusable = [
      { GOOGLE_OAUTH_CLIENT_SECRET: "todo" },
      { GOOGLE_OAUTH_REDIRECT_URL: "http://bot.example/x" },
      { GOOGLE_OAUTH_REDIRECT_URL: "not an address" },
      { GOOGLE_OAUTH_CLIENT_ID: " " },
    ];
    for (const change of unusable) expect(oauthClientOf({ ...all, ...change })).toBeNull();
    expect(oauthClientOf({ ...all, GOOGLE_OAUTH_CLIENT_SECRET: `${CLIENT.secret}\n` })).toEqual(
      CLIENT,
    );
    for (const name of Object.keys(all))
      expect(oauthClientOf({ ...all, [name]: undefined })).toBeNull();
  });
});
