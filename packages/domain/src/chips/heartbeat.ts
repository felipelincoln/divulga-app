// HEARTBEAT do lease de raia. DESIGN §1 (heartbeat separado).
//
// O piso de cadência pode deixar o chip SEM puxar por minutos; o lease de raia
// expiraria e outro chip roubaria a raia. Este heartbeat roda em PARALELO ao loop
// e renova o lease das raias detidas a cada lease_raia_ttl_ms/3. Se renovar
// devolve false (perdi o lease — failover já ocorreu), o runner LARGA essa raia
// (não a serve até readquirir). TTL ≥ 3–4× o piso p/ o piso não derrubar a posse.

import type { ChipId, AccountId, Queue, GroupId } from "@divulga/queue";

export interface HeartbeatDeps {
  queue: Queue;
  accountId: string;
  chipId: ChipId;
  laneLeaseTtlMs: number;
  /** Raias detidas + epoch atual (atualizado ao adquirir/renovar). */
  heldLanes: () => Array<{ group: GroupId; epoch: number }>;
  /** Callback: o chip perdeu o lease desta raia — largar. */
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
