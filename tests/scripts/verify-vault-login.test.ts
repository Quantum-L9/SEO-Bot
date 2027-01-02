import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  REQUIRED_NAMES,
  verifyVaultLogin,
  visibleProjects,
} from "../../scripts/verify-vault-login.js";

const SECRET = "fixture-client-secret";
const OWN = "fixture-own-project";

const env = (extra: Record<string, string> = {}) => ({
  INFISICAL_CLIENT_ID: "fixture-client-id",
  INFISICAL_CLIENT_SECRET: SECRET,
  INFISICAL_PROJECT_ID: OWN,
  ...Object.fromEntries(REQUIRED_NAMES.map((name) => [name, `fixture-value-of-${name}`])),
  ...extra,
});

const hydrate = async () => ({
  bootstrap_present: true,
  source_mode: "infisical_hydrated" as const,
  result: { loaded: true, injected: 1, source: "infisical" as const },
});

/** Infisical with the projects this identity can see, and Google's token endpoint. */
const services = (projects: unknown, google: Response = Response.json({ access_token: "t" })) =>
  vi.fn(async (input: string | URL | Request) => {
    const url = String(input);
    if (url.endsWith("/universal-auth/login")) return Response.json({ accessToken: "fixture-at" });
    if (url.endsWith("/api/v1/projects")) return Response.json({ projects });
    return google;
  });

const key = () =>
  JSON.stringify({
    client_email: "bot@project.example",
    private_key: generateKeyPairSync("rsa", {
      modulusLength: 2048,
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    }).privateKey,
  });

describe("the vault sign-in check", () => {
  it("passes when the identity sees its own project only and Google takes the key", async () => {
    const fetchImpl = services([{ id: OWN }]);
    const { passed, lines } = await verifyVaultLogin(env({ GOOGLE_SERVICE_ACCOUNT_JSON: key() }), {
      hydrate,
      fetchImpl,
    });
    expect({ passed, verdicts: lines.map((line) => line.slice(0, 4)) }).toEqual({
      passed: true,
      verdicts: ["PASS", "PASS", "PASS", "PASS"],
    });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it.each([
    ["another project as well", [{ id: OWN }, { id: "other" }]],
    ["another project instead", [{ id: "other" }]],
    ["no project", []],
  ])("fails when the identity sees %s, and names none", async (_, projects) => {
    const { passed, lines } = await verifyVaultLogin(env(), {
      hydrate,
      fetchImpl: services(projects),
    });
    expect(passed).toBe(false);
    expect(lines.join("\n")).toContain(`FAIL  separation: the identity sees ${projects.length}`);
    expect(lines.join("\n")).not.toMatch(/other"|fixture-own-project/);
  });

  it("names what production needs and the vault does not hold", async () => {
    const { passed, lines } = await verifyVaultLogin(env({ DATABASE_URL: " " }), {
      hydrate,
      fetchImpl: services([{ id: OWN }]),
    });
    expect(passed).toBe(false);
    expect(lines).toContain("FAIL  names: not set: DATABASE_URL");
    // No service account is a fact to report, not a failure: Search Console is optional.
    expect(lines.at(-1)).toMatch(/^NOTE {2}Google/);
  });

  it("fails when Google refuses the service account, without the key in the log", async () => {
    const serviceAccount = key();
    const { passed, lines } = await verifyVaultLogin(
      env({ GOOGLE_SERVICE_ACCOUNT_JSON: serviceAccount }),
      {
        hydrate,
        fetchImpl: services([{ id: OWN }], new Response("invalid_grant", { status: 400 })),
      },
    );
    expect(passed).toBe(false);
    expect(lines.at(-1)).toMatch(/^FAIL {2}Google: .*HTTP 400/);
    expect(lines.join("\n")).not.toMatch(/PRIVATE KEY|bot@project\.example/);
  });

  it("fails without an identity, and asks nobody", async () => {
    const fetchImpl = services([]);
    const { passed } = await verifyVaultLogin(
      {},
      {
        hydrate: async () => ({
          bootstrap_present: false,
          source_mode: "process_env_only",
          result: { loaded: false, injected: 0, source: "env" },
        }),
        fetchImpl,
      },
    );
    expect(passed).toBe(false);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("reports a refused sign-in by its status, never by its body", async () => {
    const refused = vi.fn(async () => new Response(`no such ${SECRET}`, { status: 401 }));
    await expect(visibleProjects(env(), refused)).rejects.toThrow(/^sign-in: HTTP 401$/);
  });
});
