/* L9_META
 * layer: test
 * role: test
 * status: active
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { loadDatabaseUrl } from "../../src/core/config.js";

const URL_VALUE = "postgresql://user:pw@db:5432/app";

/** The deploy starts a migration with the vault's values: no REDIS_URL, no POSTHOG_API_URL. */
describe("loadDatabaseUrl", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("needs no other setting", () => {
    for (const name of ["REDIS_URL", "POSTHOG_API_URL", "L9_MEMORY_URL", "PAGESPEED_API_KEY"]) {
      vi.stubEnv(name, undefined);
    }
    vi.stubEnv("DATABASE_URL", URL_VALUE);
    expect(loadDatabaseUrl()).toBe(URL_VALUE);
  });

  it("refuses a missing address and names it", () => {
    vi.stubEnv("DATABASE_URL", undefined);
    expect(() => loadDatabaseUrl()).toThrow(/DATABASE_URL/);
  });
});
