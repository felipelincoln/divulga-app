// Test config for @divulga/workers.
//
// The runtime e2e (orquestracao.e2e.test.ts) is an INTEGRATION test: it runs
// against the real Postgres (DATABASE_URL), like the @divulga/domain/@divulga/queue
// tests. We serialize execution (a single fork, no file parallelism) so the
// suite has the database to itself — the cleanup cycles don't collide with
// fixtures from other suites of the same account.

import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    fileParallelism: false,
    pool: "forks",
    poolOptions: {
      forks: { singleFork: true },
    },
    // The end-to-end pipeline (connect→relay→runner→ack) uses clock-driven loops
    // + polling; give the default timeout some slack.
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
