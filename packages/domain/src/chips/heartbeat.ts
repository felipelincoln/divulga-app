// HEARTBEAT do lease de raia. DESIGN §1 (heartbeat separado).
//
// O piso de cadência pode deixar o chip SEM puxar por minutos; o lease de raia
// expiraria e outro chip roubaria a raia. Este heartbeat roda em PARALELO ao loop
// e renova o lease das raias detidas a cada lease_raia_ttl_ms/3. Se renovar
// devolve false (perdi o lease — failover já ocorreu), o runner LARGA essa raia
// (não a serve até readquirir). TTL ≥ 3–4× o piso p/ o piso não derrubar a posse.

import type { ChipId, ContaId, Fila, GrupoId } from "@divulga/queue";

export interface HeartbeatDeps {
  fila: Fila;
  contaId: string;
  chipId: ChipId;
  leaseRaiaTtlMs: number;
  /** Raias detidas + epoch atual (atualizado ao adquirir/renovar). */
  raiasDetidas: () => Array<{ grupo: GrupoId; epoch: number }>;
  /** Callback: o chip perdeu o lease desta raia — largar. */
  aoPerderRaia: (grupo: GrupoId) => void;
  agendar?: (ms: number, fn: () => void) => void;
}

export class HeartbeatRaia {
  private readonly d: HeartbeatDeps;
  private readonly agendar: (ms: number, fn: () => void) => void;
  private ativo = false;

  constructor(deps: HeartbeatDeps) {
    this.d = deps;
    this.agendar = deps.agendar ?? ((ms, fn) => void setTimeout(fn, ms));
  }

  iniciar(): void {
    this.ativo = true;
    this.agendarProximo();
  }

  parar(): void {
    this.ativo = false;
  }

  private agendarProximo(): void {
    if (!this.ativo) return;
    this.agendar(Math.max(1, Math.floor(this.d.leaseRaiaTtlMs / 3)), () => void this.tick());
  }

  async tick(): Promise<void> {
    for (const { grupo, epoch } of this.d.raiasDetidas()) {
      const ok = await this.d.fila.renovarLeaseRaia(
        this.d.contaId as ContaId,
        grupo,
        this.d.chipId,
        epoch,
        this.d.leaseRaiaTtlMs,
      );
      if (!ok) this.d.aoPerderRaia(grupo);
    }
    this.agendarProximo();
  }
}
