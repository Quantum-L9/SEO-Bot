/* L9_META
 * layer: test
 * role: service_unit_test
 * status: active
 */

import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  googleAuthorizationHeader,
  loadServiceAccount,
  SEARCH_CONSOLE_READONLY_SCOPE,
} from "../../src/services/google-service-account.js";
import { GoogleSearchConsoleSitemapAdapter } from "../../src/services/search-submission.js";
import { fakeFetch, publicLookup } from "../modules/discoverability/fake-site.js";

const PASTED = "pasted-service-account-material";
const enoent = async (path: string): Promise<string> => {
  throw new Error(`ENOENT: no such file or directory, open '${path}'`);
};

describe("service-account credential loading", () => {
  it("does not echo a value that is neither JSON nor a readable path", async () => {
    await expect(loadServiceAccount(PASTED, enoent)).rejects.toThrow(
      "GOOGLE_SERVICE_ACCOUNT_JSON names a file that cannot be read",
    );
  });

  it("keeps it out of a submission result, which is stored as a receipt", async () => {
    const adapter = new GoogleSearchConsoleSitemapAdapter(
      {
        NODE_ENV: "production",
        SEARCH_SUBMISSION_DRY_RUN: false,
        SEARCH_SUBMISSION_MAX_URLS: 1,
        GOOGLE_SERVICE_ACCOUNT_JSON: PASTED,
      },
      { lookup: publicLookup, fetchImpl: fakeFetch({}), readFileImpl: enoent },
    );
    const result = await adapter.submit({
      siteUrl: "https://www.site.example",
      sitemapUrl: "https://www.site.example/sitemap.xml",
      urls: [],
    });
    expect(result.status).toBe("failed");
    expect(JSON.stringify(result)).not.toContain(PASTED);
  });
});

describe("the assertion sent to Google", () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const serviceAccountJson = JSON.stringify({
    client_email: "reader@project.example",
    private_key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  });
  const ask = async (subject: string | undefined, answer: Response) => {
    let claims: Record<string, unknown> = {};
    const result = googleAuthorizationHeader({
      serviceAccountJson,
      scope: SEARCH_CONSOLE_READONLY_SCOPE,
      subject,
      now: new Date("2027-01-02T12:00:00Z"),
      send: async (_url, init) => {
        const assertion = new URLSearchParams(String(init.body)).get("assertion") ?? "";
        claims = JSON.parse(Buffer.from(assertion.split(".")[1] ?? "", "base64url").toString());
        return answer;
      },
    });
    return { result: await result.catch((error: Error) => error), claims };
  };
  const granted = () => Response.json({ access_token: "t" });

  it("names a user only when one is given, and asks for the read-only scope either way", async () => {
    const own = await ask(undefined, granted());
    expect(own.claims).toMatchObject({
      iss: "reader@project.example",
      scope: "https://www.googleapis.com/auth/webmasters.readonly",
    });
    expect(own.claims).not.toHaveProperty("sub");
    const delegated = await ask("reports@client.example", granted());
    expect(delegated.claims).toMatchObject({
      iss: "reader@project.example",
      sub: "reports@client.example",
      scope: "https://www.googleapis.com/auth/webmasters.readonly",
    });
  });

  it("says why Google refused, in Google's own word and nothing else", async () => {
    const body = { error: "unauthorized_client", error_description: "reports@client.example" };
    const refused = await ask("reports@client.example", Response.json(body, { status: 401 }));
    expect(String(refused.result)).toContain("HTTP 401 (unauthorized_client)");
    expect(String(refused.result)).not.toContain("reports@");
    const odd = await ask(undefined, Response.json({ error: "key: abc" }, { status: 400 }));
    expect(String(odd.result)).toMatch(/HTTP 400$/);
  });
});
