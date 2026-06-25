// ATRIBUIDOR — grupo → chip, guloso least-loaded, incremental e estável. DESIGN §7.
//
// Worker singleton por conta, dirigido por evento de invalidação (debounce).
// Recalcula só em mudança DURÁVEL (chip entra/sai/bane, membership muda, volume
// desloca). Grava atribuicao_grupo {chip_preferido_id, chip_fallback_id} e
// espelha grupo.chip_preferido_id.
//
// Atribuição é PREFERÊNCIA, não trava: define quem TENTA puxar primeiro. A
// exclusividade dura é o lease_raia (fila). A invalidação nunca encurta lease
// ativo — o novo preferido só puxa quando o lease vigente expira/é cedido.
//
// Algoritmo (sem solver):
//  1. Elegibilidade por grupo: chips com chip_grupo(participa, pode_enviar) +
//     chip.estado=ativo + sessão operável.
//  2. FORÇADOS: grupo com 1 único candidato → vai obrigatoriamente p/ ele.
//  3. RESTO least-loaded: cada grupo → candidato de MENOR carga acumulada
//     (carga = grupo.volume_medio_dia). Empate → mantém a atribuição ATUAL.
//  4. INCREMENTAL/ESTÁVEL: parte do vigente; só remaneja o necessário.
//  5. FALLBACK: 2º melhor candidato elegível (preferência de runtime).

import type { PrismaClient } from "@divulga/db";
import { withAccount } from "@divulga/db";
import type { ChipId, GroupId } from "@divulga/queue";

export interface AssignerDeps {
  db: PrismaClient;
  /** Sessões operáveis AGORA (chips com socket aberto). Default: todos ativos. */
  sessionOperable?: (chipId: ChipId) => boolean;
}

export interface GroupAssignmentResult {
  groupId: GroupId;
  preferred: ChipId | null;
  fallback: ChipId | null;
}

interface EligibleGroup {
  groupId: string;
  volume: number;
  currentPreferred: string | null;
  candidates: string[]; // chip ids elegíveis
}

export class Assigner {
  private readonly db: PrismaClient;
  private readonly sessionOperable: (chipId: ChipId) => boolean;

  constructor(deps: AssignerDeps) {
    this.db = deps.db;
    this.sessionOperable = deps.sessionOperable ?? (() => true);
  }

  /**
   * Recalcula a atribuição da conta e PERSISTE (atribuicao_grupo + espelho em
   * grupo.chip_preferido_id). Devolve o plano resultante.
   */
  async recalculate(accountId: string): Promise<GroupAssignmentResult[]> {
    const groups = await this.loadEligible(accountId);

    // Plano = least-loaded incremental.
    const assignmentPlan = plan(groups);

    // Persiste atribuicao_grupo + espelho.
    await withAccount(
      accountId,
      async (tx) => {
        for (const r of assignmentPlan) {
          await tx.groupAssignment.upsert({
            where: { groupId: r.groupId },
            update: {
              preferredChipId: r.preferred,
              fallbackChipId: r.fallback,
              recalculatedAt: new Date(),
            },
            create: {
              groupId: r.groupId,
              preferredChipId: r.preferred,
              fallbackChipId: r.fallback,
            },
          });
          await tx.group.update({
            where: { id: r.groupId },
            data: { preferredChipId: r.preferred },
          });
        }
      },
      this.db,
    );

    return assignmentPlan.map((r) => ({
      groupId: r.groupId as GroupId,
      preferred: (r.preferred as ChipId) ?? null,
      fallback: (r.fallback as ChipId) ?? null,
    }));
  }

  /** Raias que um chip pode servir AGORA (é o preferido + é candidato elegível). */
  async chipLanes(accountId: string, chipId: ChipId): Promise<GroupId[]> {
    const rows = await withAccount(
      accountId,
      (tx) =>
        tx.group.findMany({
          where: { accountId, preferredChipId: chipId, state: "active" },
          select: { id: true },
        }),
      this.db,
    );
    return rows.map((r) => r.id as GroupId);
  }

  private async loadEligible(accountId: string): Promise<EligibleGroup[]> {
    return withAccount(
      accountId,
      async (tx) => {
        const groups = await tx.group.findMany({
          where: { accountId, state: "active", enabled: true },
          select: {
            id: true,
            avgDailyVolume: true,
            preferredChipId: true,
            chipGroups: {
              where: {
                participates: true,
                canSend: true,
                chip: { state: "active" },
              },
              select: { chipId: true },
            },
          },
        });

        return groups.map((g) => ({
          groupId: g.id,
          volume: Number(g.avgDailyVolume),
          currentPreferred: g.preferredChipId,
          candidates: g.chipGroups
            .map((cg) => cg.chipId)
            .filter((c) => this.sessionOperable(c as ChipId)),
        }));
      },
      this.db,
    );
  }
}

/**
 * Núcleo PURO do algoritmo (testável sem DB). Atribui cada grupo a um chip
 * preferido (least-loaded, estável) + escolhe um fallback. Carga = soma do
 * volume dos grupos já atribuídos àquele chip.
 */
export function plan(groups: EligibleGroup[]): Array<{
  groupId: string;
  preferred: string | null;
  fallback: string | null;
}> {
  const load = new Map<string, number>();
  const result: Array<{ groupId: string; preferred: string | null; fallback: string | null }> = [];

  // 1. FORÇADOS primeiro (1 único candidato) — fixam a carga base.
  const forced = groups.filter((g) => g.candidates.length === 1);
  const rest = groups.filter((g) => g.candidates.length !== 1);

  for (const g of forced) {
    const chip = g.candidates[0]!;
    load.set(chip, (load.get(chip) ?? 0) + g.volume);
    result.push({
      groupId: g.groupId,
      preferred: chip,
      fallback: null, // único candidato → sem fallback
    });
  }

  // 2. RESTO least-loaded, processando grupos de MAIOR volume primeiro (bin-packing
  //    guloso estável). Empate de carga → mantém a atribuição atual (estabilidade).
  const sortedRest = [...rest].sort((a, b) => b.volume - a.volume);
  for (const g of sortedRest) {
    if (g.candidates.length === 0) {
      result.push({ groupId: g.groupId, preferred: null, fallback: null });
      continue;
    }
    // Escolhe o candidato de menor carga; empate → o atual, senão o 1º.
    const sorted = [...g.candidates].sort((c1, c2) => {
      const d = (load.get(c1) ?? 0) - (load.get(c2) ?? 0);
      if (d !== 0) return d;
      // estabilidade: o atual preferido ganha o desempate.
      if (c1 === g.currentPreferred) return -1;
      if (c2 === g.currentPreferred) return 1;
      return c1 < c2 ? -1 : 1;
    });
    const preferred = sorted[0]!;
    const fallback = sorted[1] ?? null;
    load.set(preferred, (load.get(preferred) ?? 0) + g.volume);
    result.push({ groupId: g.groupId, preferred, fallback });
  }

  return result;
}
