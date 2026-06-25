// Lane lease HEARTBEAT. DESIGN §1 (separate heartbeat).
//
// The cadence floor can leave the chip WITHOUT pulling for minutes; the lane lease
// would expire and another chip would steal the lane. This heartbeat runs in
// PARALLEL to the loop and renews the lease of the held lanes every
// lane_lease_ttl_ms/3. If renew returns false (lost the lease — failover already
// happened), the runner DROPS that lane (doesn't serve it until reacquired). TTL ≥
// 3–4× the floor so the floor doesn't knock out the holding.

import type { ChipId, AccountId, Queue, GroupId } from "@divulga/queue";

export interface HeartbeatDeps {
  queue: Queue;
  accountId: string;
  chipId: ChipId;
  laneLeaseTtlMs: number;
  /** Held lanes + current epoch (updated on acquire/renew). */
  heldLanes: () => Array<{ group: GroupId; epoch: number }>;
  /** Callback: the chip lost this lane's lease — drop it. */
  onLoseLane: (group: GroupId) => void;
  schedule?: (ms: number, fn: () => void) => void;
}

export class LaneHeartbeat {
  private readonly d: HeartbeatDeps;
  private readonly schedule: (ms: number, fn: () => void) => void;
  private active = false;

  constructor(deps: HeartbeatDeps) {
    this.d = deps;
    this.schedule = deps.schedule ?? ((ms, fn) => void setTimeout(fn, ms));
  }

  start(): void {
    this.active = true;
    this.scheduleNext();
  }

  stop(): void {
    this.active = false;
  }

  private scheduleNext(): void {
    if (!this.active) return;
    this.schedule(Math.max(1, Math.floor(this.d.laneLeaseTtlMs / 3)), () => void this.tick());
  }

  async tick(): Promise<void> {
    for (const { group, epoch } of this.d.heldLanes()) {
      const ok = await this.d.queue.renewLaneLease(
        this.d.accountId as AccountId,
        group,
        this.d.chipId,
        epoch,
        this.d.laneLeaseTtlMs,
      );
      if (!ok) this.d.onLoseLane(group);
    }
    this.scheduleNext();
  }
}
