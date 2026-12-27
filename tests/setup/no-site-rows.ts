/* L9_META
 * layer: test
 * role: test_fixture
 * status: active
 */

/**
 * The unit suite has no database, and a paid call is refused when the site's ids cannot be
 * looked up. Here the lookup answers as a database without a row for the site: one id, the
 * caller's own. A test about the lookup sets its own answer; the real one is tested on Postgres
 * in tests/live/site-spend.live.test.ts, which does not load this file.
 */

import { vi } from "vitest";

vi.mock("../../src/build-intelligence/site-spend-ids.js", () => ({
  siteSpendIds: async (clientId: string) => [clientId],
}));
