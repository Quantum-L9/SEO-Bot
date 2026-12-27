import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    // Gate 5 lives in `vitest.live.config.ts` — it needs a real Postgres and
    // Redis, and a default run that silently skipped them would report green
    // for a gate it never reached. `npm run test:live` is the way in.
    exclude: ["**/node_modules/**", "**/dist/**", "tests/live/**"],
    // Each test file gets a private on-disk root for the run-evidence store,
    // so parallel files cannot delete each other's persisted state (seo-s9).
    // A paid call looks up the site in the database; the unit suite has none.
    setupFiles: ["tests/setup/isolated-run-evidence-dir.ts", "tests/setup/no-site-rows.ts"],
    // Core's verification sets L9_ANALYZE_VITEST_REPORTER to its own reporter,
    // which records what this run collected for the Analyze receipt
    // (Quantum-L9/l9-ci-core docs/analyze-receipt.md). Unset, as on a
    // developer's machine, this is Vitest's default reporter and nothing else.
    reporters: [...configDefaults.reporters, process.env.L9_ANALYZE_VITEST_REPORTER ?? ""].filter(
      Boolean,
    ),
  },
});
