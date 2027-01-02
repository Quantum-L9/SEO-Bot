/* L9_META
 * layer: test
 * role: module_unit_test
 * status: active
 */

/** ADR-0030: what a consent link carries, what is accepted, how the token is kept and renewed. */

import { describe, expect, it, vi } from "vitest";
import {
  acceptConsent,
  clientOfState,
  consentUrl,
  type GrantStore,
  LINK_DAYS,
  oauthClientOf,
  openToken,
  renewAccess,
  type SearchConsoleGrant,
  sealToken,
} from "../../../src/modules/search-measurement/google-grant.js";

const CLIENT = {
  id: "fixture-client.apps.example",
  secret: "fixture-oauth-client-secret",
  redirectUrl: "https://bot.example/google/search-console/consent",
};
const A = "00000000-0000-4000-8000-00000000000a";
const B = "00000000-0000-4000-8000-00000000000b";
const READ = "https://www.googleapis.com/auth/webmasters.readonly";
const REFRESH = "fixture-refresh-token";
const NOW = new Date("2027-01-02T12:00:00Z");

class MemoryGrants implements GrantStore {
  rows = new Map<string, SearchConsoleGrant>();
  find = async (id: string) => this.rows.get(id) ?? null;
  save = async (id: string, sealedRefreshToken: string) => {
    this.rows.set(id, { sealedRefreshToken, refusedAt: null });
  };
  renewed = async (id: string) => {
    const row = this.rows.get(id);
    if (row) row.refusedAt = null;
  };
  refused = async (id: string, at: Date) => {
    const row = this.rows.get(id);
    if (!row || row.refusedAt) return false;
    row.refusedAt = at;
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

const accept = (send: ReturnType<typeof google>, store = new MemoryGrants()) =>
  acceptConsent({
    client: CLIENT,
    clientId: A,
    property: "sc-domain:site.example",
    code: "fixture-code",
    store,
    send,
    now: NOW,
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
    const later = (days: number) => new Date(NOW.getTime() + days * 86_400_000);
    expect(clientOfState(CLIENT, state, later(LINK_DAYS - 1))).toBe(A);
    expect(clientOfState(CLIENT, state, later(LINK_DAYS))).toBeNull();
    const [, expires, signature] = state.split(".");
    for (const forged of [
      `${B}.${expires}.${signature}`,
      `${A}.${Number(expires) + 999}.${signature}`,
      `${A}.${expires}.`,
      `${state}.x`,
      "",
    ])
      expect(clientOfState(CLIENT, forged, NOW)).toBeNull();
    expect(clientOfState({ ...CLIENT, secret: "another-oauth-secret" }, state, NOW)).toBeNull();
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
    ["property_not_visible", [200, GRANTED], [403, { error: {} }]],
    ["property_not_visible", [200, GRANTED], [404, {}]],
    ["property_not_visible", [200, GRANTED], [200, { permissionLevel: "siteUnverifiedUser" }]],
  ] as const)("refuses %s and keeps nothing", async (reason, token, site) => {
    const store = new MemoryGrants();
    const send = google([...token], [...site]);
    expect(await accept(send, store)).toEqual({ connected: false, reason });
    expect(store.rows.size).toBe(0);
  });

  it("does not call a fault at Google a refusal, and keeps the grant there was", async () => {
    const store = new MemoryGrants();
    await store.save(A, "earlier");
    await expect(accept(google([200, GRANTED], [503, {}]), store)).rejects.toMatchObject({
      code: "unavailable",
    });
    await expect(accept(google([400, { error: "invalid_grant" }]), store)).rejects.toMatchObject({
      code: "unauthorized",
    });
    expect(store.rows.get(A)?.sealedRefreshToken).toBe("earlier");
  });
});

describe("renewing", () => {
  const setup = async () => {
    const store = new MemoryGrants();
    await store.save(A, sealToken(CLIENT, A, REFRESH));
    const onRefused = vi.fn(async () => {});
    const renew = async (send: ReturnType<typeof google>) =>
      renewAccess({
        client: CLIENT,
        clientId: A,
        grant: (await store.find(A)) as SearchConsoleGrant,
        store,
        send,
        now: NOW,
        onRefused,
      });
    return { store, onRefused, renew };
  };

  it("gets new access by itself, without a person", async () => {
    const { renew, onRefused } = await setup();
    const send = google([200, { access_token: "fixture-access" }]);
    expect(await renew(send)).toEqual({ authorization: "Bearer fixture-access" });
    const sent = new URLSearchParams(String(send.mock.calls[0]?.[1].body));
    expect(sent.get("grant_type")).toBe("refresh_token");
    expect(sent.get("refresh_token")).toBe(REFRESH);
    expect(onRefused).not.toHaveBeenCalled();
  });

  it("raises the alarm once when Google ends the consent, and again after a new one ends", async () => {
    const { store, renew, onRefused } = await setup();
    const ended = google([400, { error: "invalid_grant", error_description: REFRESH }]);
    for (const _ of [1, 2])
      await expect(renew(ended)).rejects.toThrow(
        /^Google's sign-in refused: HTTP 400 \(invalid_grant\)$/,
      );
    expect(onRefused).toHaveBeenCalledTimes(1);
    await store.save(A, sealToken(CLIENT, A, REFRESH));
    await expect(renew(ended)).rejects.toMatchObject({ code: "unauthorized" });
    expect(onRefused).toHaveBeenCalledTimes(2);
  });

  it("raises no alarm for a fault that passes", async () => {
    const { store, renew, onRefused } = await setup();
    for (const status of [429, 503])
      await expect(renew(google([status, {}]))).rejects.toMatchObject({ code: "unavailable" });
    const lost = vi.fn(async () => Promise.reject(new TypeError("fetch failed")));
    await expect(renew(lost)).rejects.toMatchObject({ code: "unavailable" });
    expect(onRefused).not.toHaveBeenCalled();
    expect(store.rows.get(A)?.refusedAt).toBeNull();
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
    for (const name of Object.keys(all))
      expect(oauthClientOf({ ...all, [name]: undefined })).toBeNull();
  });
});
