// Test config for @divulga/shopee.
//
// `repos.integration.test.ts` runs against the real Postgres (DATABASE_URL) and
// cleans up via afterEach. We serialize execution per file (a single fork) so
// any integration suite has the database to itself — same stance as
// @divulga/domain. The pure tests (signing/anti-ssrf/token-bucket/...) don't
// touch the database; serializing them costs little.

import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    fileParallelism: false,
    pool: "forks",
    poolOptions: {
      forks: { singleFork: true },
    },
  },
});
