// GROUPS lifecycle SERVICE — the single canonical enable/disable use case.
//
// Both transitions run their side-effects inside one withAccount tx: cancel the
// group's pending+unlocked jobs (a disabled group is INERT; a re-enabled one must
// not fire links queued before/during the disable) THEN flip `state` + stamp
// `disabledAt`. enable additionally fires a best-effort per-group resync (refresh
// name/count/members from a live member chip) — fire-and-forget, never blocks the
// state write. The resync dependency is injected so domain stays free of the
// worker-runtime wiring (apps/workers owns resyncGroupOnEnable).

import type { PrismaClient } from "@divulga/db";
import { withAccount } from "@divulga/db";

import { cancelGroupJobs } from "./jobs.js";

export interface GroupLifecycleDeps {
  db: PrismaClient;
  resyncGroupOnEnable: (accountId: string, groupId: string) => Promise<void>;
}

export function makeGroupLifecycle(deps: GroupLifecycleDeps) {
  return {
    async disable(accountId: string, groupId: string) {
      return withAccount(
        accountId,
        async (tx) => {
          await cancelGroupJobs(tx, accountId, groupId, "group disabled");
          return tx.group.update({
            where: { id: groupId },
            data: { state: "disabled", disabledAt: new Date() },
          });
        },
        deps.db,
      );
    },
    async enable(accountId: string, groupId: string) {
      const updated = await withAccount(
        accountId,
        async (tx) => {
          // Sweep any pending job that slipped in during the disable window (a
          // producer fan-out racing the disable) BEFORE re-opening the gate, so a
          // re-enabled group never fires a link queued before/during the disable.
          await cancelGroupJobs(tx, accountId, groupId, "group disabled");
          return tx.group.update({
            where: { id: groupId },
            data: { state: "active", disabledAt: null },
          });
        },
        deps.db,
      );
      // PER-GROUP resync — refresh name/count/members from a live member chip
      // (best-effort, fire-and-forget). No member chip → frozen DB values stay.
      void deps.resyncGroupOnEnable(accountId, groupId).catch((e) =>
        console.error("[group.enable] resync failed", e),
      );
      return updated;
    },
  };
}
