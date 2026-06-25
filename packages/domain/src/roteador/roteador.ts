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
import { withAccount } from "@divulga/db";
import type { GroupId } from "@divulga/queue";

import {
  DEFAULT_MEMBER_LIMIT,
  inviteUrl,
  type RoutingOutcome,
  type InviteTransportReader,
} from "./tipos.js";

export interface RouterDeps {
  db: PrismaClient;
  /** Port p/ ler invite code + contagem de membros via chip admin (fake nos testes). */
  transport: InviteTransportReader;
  /** Limite de membros por grupo. Default 1024. */
  memberLimit?: number;
  /** TTL do cache de invite code (ms). Default 24h. */
  inviteTtlMs?: number;
  /** TTL do snapshot de membros p/ reseed do espaço (ms). Default 5min. */
  membersTtlMs?: number;
  /** Relógio (testável). */
  now?: () => Date;
}

export class Router {
  private readonly db: PrismaClient;
  private readonly transport: InviteTransportReader;
  private readonly memberLimit: number;
  private readonly inviteTtlMs: number;
  private readonly membersTtlMs: number;
  private readonly now: () => Date;

  constructor(deps: RouterDeps) {
    this.db = deps.db;
    this.transport = deps.transport;
    this.memberLimit = deps.memberLimit ?? DEFAULT_MEMBER_LIMIT;
    this.inviteTtlMs = deps.inviteTtlMs ?? 24 * 60 * 60 * 1000;
    this.membersTtlMs = deps.membersTtlMs ?? 5 * 60 * 1000;
    this.now = deps.now ?? (() => new Date());
  }

  /**
   * Roteia um clique no link `conviteLinkId`. `origemLabel` é rótulo OPACO (default
   * = origem do link). Registra o clique (convite_clique_evento) com o desfecho.
   */
  async route(
    accountId: string,
    inviteLinkId: string,
    sourceLabel?: string | null,
  ): Promise<RoutingOutcome> {
    // 1. Carrega o link e valida que está roteável (ativo).
    const link = await withAccount(
      accountId,
      (tx) =>
        tx.inviteLink.findUnique({
          where: { id: inviteLinkId },
          select: { id: true, state: true, sourceLabel: true },
        }),
      this.db,
    );
    if (!link || link.state !== "ativo") {
      return { type: "link_invalido" };
    }
    const source = sourceLabel ?? link.sourceLabel ?? null;

    // 2. Loop de roteamento: reserva o melhor grupo elegível; se o envio (leitura do
    //    invite) falhar por cheio/inelegível, marca esse grupo como esgotado e tenta
    //    o próximo. Termina em "roteado" ou "sem_grupo".
    const excluded = new Set<string>();
    for (;;) {
      const groupId = await this.reserveBestGroup(accountId, inviteLinkId, excluded);
      if (!groupId) {
        await this.registerClick(accountId, inviteLinkId, source, null, true);
        // NOTIF: `captacao_sem_grupo` (clique de convite sem grupo elegível =
        // capacidade esgotada) está nos docs (metricas L16, roteador L16) mas NÃO
        // tem tipo correspondente no catálogo dos 12 (tipos.ts). Sem emissor por
        // ora — definir o tipo no enum/catálogo (entidade=link_convite, severidade
        // aviso) e então fiar aqui: notif.emitir({tipo:'captacao_sem_grupo',
        // entidadeRef: conviteLinkId}). Deferido p/ a fase de catálogo+integração.
        return { type: "sem_grupo" };
      }

      const inviteCode = await this.obtainInviteCode(accountId, groupId);
      if (!inviteCode) {
        // Grupo virou inelegível (sem chip admin / code revogado persistente).
        // Devolve o espaço reservado e exclui da rodada.
        await this.returnSpace(accountId, inviteLinkId, groupId);
        excluded.add(groupId);
        continue;
      }

      await this.registerClick(accountId, inviteLinkId, source, groupId, false);
      return {
        type: "roteado",
        groupId: groupId as GroupId,
        inviteCode,
        url: inviteUrl(inviteCode),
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
  private async reserveBestGroup(
    accountId: string,
    inviteLinkId: string,
    excluded: Set<string>,
  ): Promise<string | null> {
    const excluidosArr = [...excluded];
    return withAccount(
      accountId,
      async (tx) => {
        // Passo 1: TRAVA atômico do melhor candidato (SELECT ... FOR UPDATE SKIP
        // LOCKED LIMIT 1) como statement PRÓPRIO. SKIP LOCKED faz cliques concorrentes
        // pularem a linha já travada por outro e caírem no próximo grupo com espaço —
        // distribuindo sem bloquear nem estourar. (Embutir o SELECT no FROM de um
        // UPDATE faz o lock do subselect e o re-lock do UPDATE se atropelarem e o
        // SKIP LOCKED "pular pra vazio"; separar em 2 statements evita isso.)
        const escolha = await tx.$queryRaw<{ group_id: string }[]>`
          SELECT clg.grupo_id AS grupo_id
            FROM convite_link_grupo clg
            JOIN grupo g ON g.id = clg.grupo_id
           WHERE clg.convite_link_id = ${inviteLinkId}::text
             AND clg.espaco_estimado > 0
             AND g.estado = 'ativo'
             AND g.membership NOT IN ('cheio', 'inelegivel', 'saiu')
             AND NOT (clg.grupo_id = ANY(${excluidosArr}::text[]))
           ORDER BY clg.espaco_estimado DESC, clg.grupo_id
           FOR UPDATE OF clg SKIP LOCKED
           LIMIT 1
        `;
        const groupId = escolha[0]?.group_id;
        if (!groupId) return null;

        // Passo 2: decrementa o espaço do grupo travado (reserva otimista consumada).
        await tx.inviteLinkGroup.update({
          where: { conviteLinkId_grupoId: { inviteLinkId, groupId } },
          data: { estimatedSpace: { decrement: 1 } },
        });
        return groupId;
      },
      this.db,
    );
  }

  /** Devolve 1 vaga ao espaço estimado (rollback de uma reserva não consumada). */
  private async returnSpace(
    accountId: string,
    inviteLinkId: string,
    groupId: string,
  ): Promise<void> {
    await withAccount(
      accountId,
      (tx) =>
        tx.inviteLinkGroup.updateMany({
          where: { inviteLinkId, groupId },
          data: { estimatedSpace: { increment: 1 } },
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
  async reconcileSpace(accountId: string, inviteLinkId: string): Promise<number> {
    const now = this.now();
    const freshLimit = new Date(now.getTime() - this.membersTtlMs);

    return withAccount(
      accountId,
      async (tx) => {
        const groups = await tx.inviteLinkGroup.findMany({
          where: { inviteLinkId },
          select: {
            groupId: true,
            group: { select: { membersCount: true, membersCountReadAt: true } },
          },
        });

        let n = 0;
        for (const g of groups) {
          const lido = g.group.membersCountReadAt;
          if (!lido || lido < freshLimit) continue;
          const members = g.group.membersCount ?? 0;
          const espaco = Math.max(0, this.memberLimit - members);
          await tx.inviteLinkGroup.update({
            where: { conviteLinkId_grupoId: { inviteLinkId, groupId: g.groupId } },
            data: { estimatedSpace: espaco },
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
  private async obtainInviteCode(accountId: string, groupId: string): Promise<string | null> {
    const now = this.now();
    const freshLimit = new Date(now.getTime() - this.inviteTtlMs);

    const cache = await withAccount(
      accountId,
      (tx) =>
        tx.groupInviteCache.findUnique({
          where: { groupId },
          select: { inviteCode: true, readAt: true, valid: true },
        }),
      this.db,
    );

    if (cache && cache.valid && cache.readAt >= freshLimit) {
      return cache.inviteCode;
    }

    // Cache ausente/expirado/inválido → relê via transporte (chip admin).
    let code: string;
    try {
      code = await this.transport.readInviteCode(groupId);
    } catch {
      // Sem chip admin operável ou leitura falhou de vez → inelegível.
      await this.markInviteInvalid(accountId, groupId);
      return null;
    }

    await withAccount(
      accountId,
      (tx) =>
        tx.groupInviteCache.upsert({
          where: { groupId },
          update: { inviteCode: code, readAt: now, valid: true },
          create: { groupId, inviteCode: code, readAt: now, valid: true },
        }),
      this.db,
    );
    return code;
  }

  private async markInviteInvalid(accountId: string, groupId: string): Promise<void> {
    // Upsert: grava/atualiza um tombstone valido=false p/ registrar a inelegibilidade
    // mesmo quando nunca houve cache (1ª leitura já falhou). Preserva o code antigo
    // (se havia) p/ auditoria; a flag valido=false é o que importa p/ a re-busca.
    await withAccount(
      accountId,
      (tx) =>
        tx.groupInviteCache.upsert({
          where: { groupId },
          update: { valid: false },
          create: { groupId, inviteCode: "", readAt: this.now(), valid: false },
        }),
      this.db,
    );
  }

  private async registerClick(
    accountId: string,
    inviteLinkId: string,
    sourceLabel: string | null,
    routedToGroupId: string | null,
    noEligibleGroup: boolean,
  ): Promise<void> {
    await withAccount(
      accountId,
      (tx) =>
        tx.inviteClickEvent.create({
          data: {
            id: randomUUID(),
            accountId,
            inviteLinkId,
            sourceLabel,
            routedToGroupId,
            noEligibleGroup,
            ts: this.now(),
          },
        }),
      this.db,
    );
  }
}
