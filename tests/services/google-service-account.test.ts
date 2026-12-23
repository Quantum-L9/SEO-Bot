/* L9_META
 * layer: test
 * role: service_unit_test
 * status: active
 */

import { describe, expect, it } from "vitest";
import { loadServiceAccount } from "../../src/services/google-service-account.js";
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
