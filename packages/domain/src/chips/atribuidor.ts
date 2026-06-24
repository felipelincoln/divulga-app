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
import { withConta } from "@divulga/db";
import type { ChipId, GrupoId } from "@divulga/queue";

export interface AtribuidorDeps {
  db: PrismaClient;
  /** Sessões operáveis AGORA (chips com socket aberto). Default: todos ativos. */
  sessaoOperavel?: (chipId: ChipId) => boolean;
}

export interface AtribuicaoGrupoResultado {
  grupoId: GrupoId;
  preferido: ChipId | null;
  fallback: ChipId | null;
}

interface GrupoElegivel {
  grupoId: string;
  volume: number;
  atualPreferido: string | null;
  candidatos: string[]; // chip ids elegíveis
}

export class Atribuidor {
  private readonly db: PrismaClient;
  private readonly sessaoOperavel: (chipId: ChipId) => boolean;

  constructor(deps: AtribuidorDeps) {
    this.db = deps.db;
    this.sessaoOperavel = deps.sessaoOperavel ?? (() => true);
  }

  /**
   * Recalcula a atribuição da conta e PERSISTE (atribuicao_grupo + espelho em
   * grupo.chip_preferido_id). Devolve o plano resultante.
   */
  async recalcular(contaId: string): Promise<AtribuicaoGrupoResultado[]> {
    const grupos = await this.carregarElegiveis(contaId);

    // Plano = least-loaded incremental.
    const plano = planejar(grupos);

    // Persiste atribuicao_grupo + espelho.
    await withConta(
      contaId,
      async (tx) => {
        for (const r of plano) {
          await tx.atribuicaoGrupo.upsert({
            where: { grupoId: r.grupoId },
            update: {
              chipPreferidoId: r.preferido,
              chipFallbackId: r.fallback,
              recalculadoEm: new Date(),
            },
            create: {
              grupoId: r.grupoId,
              chipPreferidoId: r.preferido,
              chipFallbackId: r.fallback,
            },
          });
          await tx.grupo.update({
            where: { id: r.grupoId },
            data: { chipPreferidoId: r.preferido },
          });
        }
      },
      this.db,
    );

    return plano.map((r) => ({
      grupoId: r.grupoId as GrupoId,
      preferido: (r.preferido as ChipId) ?? null,
      fallback: (r.fallback as ChipId) ?? null,
    }));
  }

  /** Raias que um chip pode servir AGORA (é o preferido + é candidato elegível). */
  async raiasDoChip(contaId: string, chipId: ChipId): Promise<GrupoId[]> {
    const rows = await withConta(
      contaId,
      (tx) =>
        tx.grupo.findMany({
          where: { contaId, chipPreferidoId: chipId, estado: "ativo" },
          select: { id: true },
        }),
      this.db,
    );
    return rows.map((r) => r.id as GrupoId);
  }

  private async carregarElegiveis(contaId: string): Promise<GrupoElegivel[]> {
    return withConta(
      contaId,
      async (tx) => {
        const grupos = await tx.grupo.findMany({
          where: { contaId, estado: "ativo", habilitado: true },
          select: {
            id: true,
            volumeMedioDia: true,
            chipPreferidoId: true,
            chipGrupos: {
              where: {
                participa: true,
                podeEnviar: true,
                chip: { estado: "ativo" },
              },
              select: { chipId: true },
            },
          },
        });

        return grupos.map((g) => ({
          grupoId: g.id,
          volume: Number(g.volumeMedioDia),
          atualPreferido: g.chipPreferidoId,
          candidatos: g.chipGrupos
            .map((cg) => cg.chipId)
            .filter((c) => this.sessaoOperavel(c as ChipId)),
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
export function planejar(grupos: GrupoElegivel[]): Array<{
  grupoId: string;
  preferido: string | null;
  fallback: string | null;
}> {
  const carga = new Map<string, number>();
  const resultado: Array<{ grupoId: string; preferido: string | null; fallback: string | null }> = [];

  // 1. FORÇADOS primeiro (1 único candidato) — fixam a carga base.
  const forcados = grupos.filter((g) => g.candidatos.length === 1);
  const resto = grupos.filter((g) => g.candidatos.length !== 1);

  for (const g of forcados) {
    const chip = g.candidatos[0]!;
    carga.set(chip, (carga.get(chip) ?? 0) + g.volume);
    resultado.push({
      grupoId: g.grupoId,
      preferido: chip,
      fallback: null, // único candidato → sem fallback
    });
  }

  // 2. RESTO least-loaded, processando grupos de MAIOR volume primeiro (bin-packing
  //    guloso estável). Empate de carga → mantém a atribuição atual (estabilidade).
  const restoOrdenado = [...resto].sort((a, b) => b.volume - a.volume);
  for (const g of restoOrdenado) {
    if (g.candidatos.length === 0) {
      resultado.push({ grupoId: g.grupoId, preferido: null, fallback: null });
      continue;
    }
    // Escolhe o candidato de menor carga; empate → o atual, senão o 1º.
    const ordenados = [...g.candidatos].sort((c1, c2) => {
      const d = (carga.get(c1) ?? 0) - (carga.get(c2) ?? 0);
      if (d !== 0) return d;
      // estabilidade: o atual preferido ganha o desempate.
      if (c1 === g.atualPreferido) return -1;
      if (c2 === g.atualPreferido) return 1;
      return c1 < c2 ? -1 : 1;
    });
    const preferido = ordenados[0]!;
    const fallback = ordenados[1] ?? null;
    carga.set(preferido, (carga.get(preferido) ?? 0) + g.volume);
    resultado.push({ grupoId: g.grupoId, preferido, fallback });
  }

  return resultado;
}
