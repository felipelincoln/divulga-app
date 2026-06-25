// Test helpers — fixtures (account/group/chip) + Job factory + cleanup.
// Run against the real docker Postgres (DATABASE_URL from env). The orchestrator
// brings docker up and runs the tests; here we only write/clean up rows.

import { randomUUID } from "node:crypto";

import { DEFAULT_ACCOUNT, prisma, withAccount } from "@divulga/db";
import type { Job, BlastPolicy } from "@divulga/contracts";

import type { AccountId, GroupId } from "./types.js";

export const ACCOUNT = DEFAULT_ACCOUNT as unknown as AccountId;

/** Ensures the default account exists (the seed usually already created it). */
export async function ensureAccount(): Promise<void> {
  await prisma.account.upsert({
    where: { id: DEFAULT_ACCOUNT },
    update: {},
    create: { id: DEFAULT_ACCOUNT, name: "Conta de teste" },
  });
}

/** Creates a new group (lane) and returns its id. */
export async function createGroup(subject = "raia-teste"): Promise<GroupId> {
  const id = randomUUID();
  await withAccount(DEFAULT_ACCOUNT, (tx) =>
    tx.group.create({
      data: {
        id,
        accountId: DEFAULT_ACCOUNT,
        jid: `${id}@g.us`,
        subject,
      },
    }),
  );
  return id as GroupId;
}

/** Creates a new chip (consumer) and returns its id. */
export async function createChip(label = "chip-teste"): Promise<string> {
  const id = randomUUID();
  await withAccount(DEFAULT_ACCOUNT, (tx) =>
    tx.chip.create({ data: { id, accountId: DEFAULT_ACCOUNT, label } }),
  );
  return id;
}

/** Builds a minimal Job envelope (source quick_blast = free-pass). */
export function newJob(
  group: GroupId,
  over: Partial<{
    job_id: string;
    batch_id: string;
    rate_key: string;
    blast_policy: BlastPolicy;
    text: string;
  }> = {},
): Job {
  const jobId = over.job_id ?? randomUUID();
  const batch = over.batch_id ?? randomUUID();
  return {
    job_id: jobId as Job["job_id"],
    account_id: ACCOUNT,
    group_id: group,
    source: { type: "quick_blast", blast_id: batch as never },
    batch_id: batch as Job["batch_id"],
    rate_key: (over.rate_key ?? `rk-${jobId}`) as Job["rate_key"],
    post: { type: "card", text: over.text ?? "oi" },
    ...(over.blast_policy ? { blast_policy: over.blast_policy } : {}),
  };
}

/**
 * HARD GUARD. `cleanup()` does GLOBAL `deleteMany` on chips/groups/jobs/etc, so
 * running the suite against the DEV database WIPES it (this happened once and lost
 * the paired chip + campaign + groups). Refuse unless DATABASE_URL clearly names a
 * TEST database, or ALLOW_DEV_DB_WIPE=1 is set explicitly.
 */
function assertTestDatabase(): void {
  const url = process.env.DATABASE_URL ?? "";
  const looksLikeTest = /test/i.test(url);
  if (!looksLikeTest && process.env.ALLOW_DEV_DB_WIPE !== "1") {
    throw new Error(
      "[test-helpers] cleanup() refuses to run — DATABASE_URL is not a TEST database " +
        `(${url.replace(/:[^:@/]*@/, ":***@")}). Point the tests at a dedicated test DB ` +
        "(e.g. divulga_test) or set ALLOW_DEV_DB_WIPE=1 to override. This guards the dev DB.",
    );
  }
}

/** Deletes the account's jobs/tombstones/leases — isolation between tests. */
export async function cleanup(): Promise<void> {
  assertTestDatabase();
  await withAccount(DEFAULT_ACCOUNT, async (tx) => {
    await tx.dispatch.deleteMany({});
    await tx.outbox.deleteMany({});
    await tx.jobTombstone.deleteMany({});
    await tx.job.deleteMany({});
    await tx.laneLease.deleteMany({});
  });
  // chips/groups: removed per suite (FKs); each test creates its own.
  await withAccount(DEFAULT_ACCOUNT, async (tx) => {
    await tx.chipGroup.deleteMany({});
    await tx.group.deleteMany({});
    await tx.chip.deleteMany({});
  });
}
