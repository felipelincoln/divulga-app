// ROTEADOR — ao acessar um convite_link, escolhe o MELHOR grupo entre os atendidos
// (critério menos_cheio) com RESERVA OTIMISTA e re-rota se o grupo escolhido falhar.
//
// RESERVA OTIMISTA (o ponto central): convite_link_grupo.espaco_estimado é o nº de
// vagas estimadas daquele grupo PARA ESTE LINK. A escolha do melhor grupo é um
// UPDATE atômico guardado:
//
//     UPDATE convite_link_grupo SET espaco_estimado = espaco_estimado - 1
//      WHERE (link, grupo) = (melhor candidato com espaco_estimado > 0)
//      RETURNING grupo
//
// Como o decremento e a escolha são UMA instrução com guarda `> 0`, dois cliques
// concorrentes NÃO convergem no mesmo grupo mais vazio nem estouram o limite: o 2º
// clique vê o espaço já decrementado (lock de linha do Postgres serializa o UPDATE)
// e cai no próximo grupo com espaço. Quando o snapshot de membros está obsoleto, o
// envio real pode falhar por "grupo cheio" → re-rotamos zerando aquele grupo.
//
// O espaco_estimado é (re)semeado a partir da contagem de membros cacheada (TTL):
// limite - membros. Cada clique servido o decrementa; o reseed periódico reconcilia
// com a verdade do groupMetadata.

import { randomUUID } from "node:crypto";

import type { PrismaClient } from "@divulga/db";
import { withConta } from "@divulga/db";
import type { GrupoId } from "@divulga/queue";

import {
  LIMITE_MEMBROS_PADRAO,
  urlConvite,
  type DesfechoRoteamento,
  type LeitorConviteTransporte,
} from "./tipos.js";

export interface RoteadorDeps {
  db: PrismaClient;
  /** Port p/ ler invite code + contagem de membros via chip admin (fake nos testes). */
  transporte: LeitorConviteTransporte;
  /** Limite de membros por grupo. Default 1024. */
  limiteMembros?: number;
  /** TTL do cache de invite code (ms). Default 24h. */
  inviteTtlMs?: number;
  /** TTL do snapshot de membros p/ reseed do espaço (ms). Default 5min. */
  membrosTtlMs?: number;
  /** Relógio (testável). */
  now?: () => Date;
}

export class Roteador {
  private readonly db: PrismaClient;
  private readonly transporte: LeitorConviteTransporte;
  private readonly limiteMembros: number;
  private readonly inviteTtlMs: number;
  private readonly membrosTtlMs: number;
  private readonly now: () => Date;

  constructor(deps: RoteadorDeps) {
    this.db = deps.db;
    this.transporte = deps.transporte;
    this.limiteMembros = deps.limiteMembros ?? LIMITE_MEMBROS_PADRAO;
    this.inviteTtlMs = deps.inviteTtlMs ?? 24 * 60 * 60 * 1000;
    this.membrosTtlMs = deps.membrosTtlMs ?? 5 * 60 * 1000;
    this.now = deps.now ?? (() => new Date());
  }

  /**
   * Roteia um clique no link `conviteLinkId`. `origemLabel` é rótulo OPACO (default
   * = origem do link). Registra o clique (convite_clique_evento) com o desfecho.
   */
  async rotear(
    contaId: string,
    conviteLinkId: string,
    origemLabel?: string | null,
  ): Promise<DesfechoRoteamento> {
    // 1. Carrega o link e valida que está roteável (ativo).
    const link = await withConta(
      contaId,
      (tx) =>
        tx.conviteLink.findUnique({
          where: { id: conviteLinkId },
          select: { id: true, estado: true, origemLabel: true },
        }),
      this.db,
    );
    if (!link || link.estado !== "ativo") {
      return { tipo: "link_invalido" };
    }
    const origem = origemLabel ?? link.origemLabel ?? null;

    // 2. Loop de roteamento: reserva o melhor grupo elegível; se o envio (leitura do
    //    invite) falhar por cheio/inelegível, marca esse grupo como esgotado e tenta
    //    o próximo. Termina em "roteado" ou "sem_grupo".
    const excluidos = new Set<string>();
    for (;;) {
      const grupoId = await this.reservarMelhorGrupo(contaId, conviteLinkId, excluidos);
      if (!grupoId) {
        await this.registrarClique(contaId, conviteLinkId, origem, null, true);
        // NOTIF: `captacao_sem_grupo` (clique de convite sem grupo elegível =
        // capacidade esgotada) está nos docs (metricas L16, roteador L16) mas NÃO
        // tem tipo correspondente no catálogo dos 12 (tipos.ts). Sem emissor por
        // ora — definir o tipo no enum/catálogo (entidade=link_convite, severidade
        // aviso) e então fiar aqui: notif.emitir({tipo:'captacao_sem_grupo',
        // entidadeRef: conviteLinkId}). Deferido p/ a fase de catálogo+integração.
        return { tipo: "sem_grupo" };
      }

      const inviteCode = await this.obterInviteCode(contaId, grupoId);
      if (!inviteCode) {
        // Grupo virou inelegível (sem chip admin / code revogado persistente).
        // Devolve o espaço reservado e exclui da rodada.
        await this.devolverEspaco(contaId, conviteLinkId, grupoId);
        excluidos.add(grupoId);
        continue;
      }

      await this.registrarClique(contaId, conviteLinkId, origem, grupoId, false);
      return {
        tipo: "roteado",
        grupoId: grupoId as GrupoId,
        inviteCode,
        url: urlConvite(inviteCode),
      };
    }
  }

  /**
   * RESERVA OTIMISTA atômica: escolhe, entre os grupos do link com espaco_estimado>0
   * (e não excluídos nesta rodada), o de MAIOR espaço (menos cheio), e decrementa em
   * 1 — tudo num único UPDATE guardado. Devolve o grupo escolhido ou null (todos
   * cheios/excluídos). O subselect com `FOR UPDATE SKIP LOCKED` serializa cliques
   * concorrentes sem deadlock.
   */
  private async reservarMelhorGrupo(
    contaId: string,
    conviteLinkId: string,
    excluidos: Set<string>,
  ): Promise<string | null> {
    const excluidosArr = [...excluidos];
    return withConta(
      contaId,
      async (tx) => {
        // Passo 1: TRAVA atômico do melhor candidato (SELECT ... FOR UPDATE SKIP
        // LOCKED LIMIT 1) como statement PRÓPRIO. SKIP LOCKED faz cliques concorrentes
        // pularem a linha já travada por outro e caírem no próximo grupo com espaço —
        // distribuindo sem bloquear nem estourar. (Embutir o SELECT no FROM de um
        // UPDATE faz o lock do subselect e o re-lock do UPDATE se atropelarem e o
        // SKIP LOCKED "pular pra vazio"; separar em 2 statements evita isso.)
        const escolha = await tx.$queryRaw<{ grupo_id: string }[]>`
          SELECT clg.grupo_id AS grupo_id
            FROM convite_link_grupo clg
            JOIN grupo g ON g.id = clg.grupo_id
           WHERE clg.convite_link_id = ${conviteLinkId}::text
             AND clg.espaco_estimado > 0
             AND g.estado = 'ativo'
             AND g.membership NOT IN ('cheio', 'inelegivel', 'saiu')
             AND NOT (clg.grupo_id = ANY(${excluidosArr}::text[]))
           ORDER BY clg.espaco_estimado DESC, clg.grupo_id
           FOR UPDATE OF clg SKIP LOCKED
           LIMIT 1
        `;
        const grupoId = escolha[0]?.grupo_id;
        if (!grupoId) return null;

        // Passo 2: decrementa o espaço do grupo travado (reserva otimista consumada).
        await tx.conviteLinkGrupo.update({
          where: { conviteLinkId_grupoId: { conviteLinkId, grupoId } },
          data: { espacoEstimado: { decrement: 1 } },
        });
        return grupoId;
      },
      this.db,
    );
  }

  /** Devolve 1 vaga ao espaço estimado (rollback de uma reserva não consumada). */
  private async devolverEspaco(
    contaId: string,
    conviteLinkId: string,
    grupoId: string,
  ): Promise<void> {
    await withConta(
      contaId,
      (tx) =>
        tx.conviteLinkGrupo.updateMany({
          where: { conviteLinkId, grupoId },
          data: { espacoEstimado: { increment: 1 } },
        }),
      this.db,
    );
  }

  /**
   * RECONCILIAÇÃO do espaço estimado a partir da contagem de membros cacheada
   * (grupo.membros_count, lido via groupMetadata). NÃO roda no caminho do clique —
   * é chamada FORA DE BANDA pelo worker que relê a membership (sob demanda/TTL),
   * exatamente quando chega um snapshot fresco. Mantê-la fora do clique é o que
   * preserva a reserva otimista: o clique só faz o decremento atômico guardado, sem
   * nunca re-inflar o espaço por baixo de uma reserva concorrente.
   *
   * Reconcilia só os grupos com leitura de membros mais nova que `membrosTtlMs`
   * (snapshot fresco => vira a verdade); grupos com snapshot velho ficam intactos
   * (preserva o estimado decrementado pelos cliques). Idempotente: reaplicar o mesmo
   * snapshot dá o mesmo espaço. Devolve quantos grupos foram reconciliados.
   */
  async reconciliarEspaco(contaId: string, conviteLinkId: string): Promise<number> {
    const agora = this.now();
    const limiteFresco = new Date(agora.getTime() - this.membrosTtlMs);

    return withConta(
      contaId,
      async (tx) => {
        const grupos = await tx.conviteLinkGrupo.findMany({
          where: { conviteLinkId },
          select: {
            grupoId: true,
            grupo: { select: { membrosCount: true, membrosCountLidoEm: true } },
          },
        });

        let n = 0;
        for (const g of grupos) {
          const lido = g.grupo.membrosCountLidoEm;
          if (!lido || lido < limiteFresco) continue;
          const membros = g.grupo.membrosCount ?? 0;
          const espaco = Math.max(0, this.limiteMembros - membros);
          await tx.conviteLinkGrupo.update({
            where: { conviteLinkId_grupoId: { conviteLinkId, grupoId: g.grupoId } },
            data: { espacoEstimado: espaco },
          });
          n++;
        }
        return n;
      },
      this.db,
    );
  }

  /**
   * Invite code do grupo, do cache (TTL) ou relido via chip admin (transporte) e
   * cacheado. Devolve null se o grupo não puder fornecer code (inelegível).
   * Re-busca quando: sem cache, cache expirado, ou cache marcado inválido.
   */
  private async obterInviteCode(contaId: string, grupoId: string): Promise<string | null> {
    const agora = this.now();
    const limiteFresco = new Date(agora.getTime() - this.inviteTtlMs);

    const cache = await withConta(
      contaId,
      (tx) =>
        tx.grupoInviteCache.findUnique({
          where: { grupoId },
          select: { inviteCode: true, lidoEm: true, valido: true },
        }),
      this.db,
    );

    if (cache && cache.valido && cache.lidoEm >= limiteFresco) {
      return cache.inviteCode;
    }

    // Cache ausente/expirado/inválido → relê via transporte (chip admin).
    let code: string;
    try {
      code = await this.transporte.lerInviteCode(grupoId);
    } catch {
      // Sem chip admin operável ou leitura falhou de vez → inelegível.
      await this.marcarInviteInvalido(contaId, grupoId);
      return null;
    }

    await withConta(
      contaId,
      (tx) =>
        tx.grupoInviteCache.upsert({
          where: { grupoId },
          update: { inviteCode: code, lidoEm: agora, valido: true },
          create: { grupoId, inviteCode: code, lidoEm: agora, valido: true },
        }),
      this.db,
    );
    return code;
  }

  private async marcarInviteInvalido(contaId: string, grupoId: string): Promise<void> {
    // Upsert: grava/atualiza um tombstone valido=false p/ registrar a inelegibilidade
    // mesmo quando nunca houve cache (1ª leitura já falhou). Preserva o code antigo
    // (se havia) p/ auditoria; a flag valido=false é o que importa p/ a re-busca.
    await withConta(
      contaId,
      (tx) =>
        tx.grupoInviteCache.upsert({
          where: { grupoId },
          update: { valido: false },
          create: { grupoId, inviteCode: "", lidoEm: this.now(), valido: false },
        }),
      this.db,
    );
  }

  private async registrarClique(
    contaId: string,
    conviteLinkId: string,
    origemLabel: string | null,
    roteadoParaGrupoId: string | null,
    semGrupoElegivel: boolean,
  ): Promise<void> {
    await withConta(
      contaId,
      (tx) =>
        tx.conviteCliqueEvento.create({
          data: {
            id: randomUUID(),
            contaId,
            conviteLinkId,
            origemLabel,
            roteadoParaGrupoId,
            semGrupoElegivel,
            ts: this.now(),
          },
        }),
      this.db,
    );
  }
}
