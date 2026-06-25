// @divulga/domain test config.
//
// Several test files in this package are INTEGRATION tests: they run against the
// same Postgres (DATABASE_URL) and share the DEFAULT_ACCOUNT, with
// beforeEach/afterEach doing `limpar()` (deleteMany of job/dispatch/group/chip/
// balance/lease). If vitest runs the files in PARALLEL (default), one file's
// cleanup cycles wipe another's fixtures mid-flight → FK violations and vanished
// rows. We serialize execution per file (a single fork, no file parallelism) so
// each integration suite has the database to itself.
//
// Pure tests (cadence/message-id/assigner/runner) don't touch the database and
// are fast; serializing them costs little and eliminates the race.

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
