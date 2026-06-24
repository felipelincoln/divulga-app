// REDIRECTOR — adapters Prisma das portas do domínio (sob RLS withConta).
//
// Cada adapter abre sua transação por chamada (stateless). A RLS exige
// `app.conta_id` setado, mas o redirector é PÚBLICO: o clicante não traz conta.
// A conta vem dos próprios registros — resolvemos o wrapper/link primeiro num
// contexto que enxergue TODAS as contas (não há multi-tenant de leitura aqui:
// o slug/par é global). Decisão: para a leitura de resolução usamos o prisma
// cru (sem withConta) — são tabelas de tracking append-only, sem segredo de
// negócio, e a chave já é única globalmente. A GRAVAÇÃO do evento roda dentro de
// withConta(conta_resolvida) p/ respeitar a policy de INSERT.

import { prisma, withConta, type PrismaClient } from "@divulga/db";
import type {
  CliquePort,
  ConvitePort,
  WrapperPort,
} from "@divulga/domain/redirect";

export function wrapperAdapter(db: PrismaClient = prisma): WrapperPort {
  return {
    async resolver(batchId, grupoId) {
      const w = await db.redirectWrapper.findUnique({
        where: { batchId_grupoId: { batchId, grupoId } },
        select: { contaId: true, batchId: true, grupoId: true, destino: true },
      });
      return w ?? null;
    },
  };
}

export function cliqueAdapter(db: PrismaClient = prisma): CliquePort {
  return {
    async gravarProduto(ev) {
      // APPEND-ONLY: create puro (nunca upsert) → 2 cliques = 2 linhas.
      await withConta(
        ev.contaId,
        (tx) =>
          tx.cliqueEvento.create({
            data: {
              contaId: ev.contaId,
              batchId: ev.batchId,
              grupoId: ev.grupoId,
              ts: ev.ts,
              tipo: "produto",
            },
          }),
        db,
      );
      // ua/ip hash: o schema atual de clique_evento não carrega colunas de
      // ua/ip (01-data-model mantém o evento mínimo: batch_id, grupo_id, ts,
      // tipo). Os hashes chegam até aqui (port) p/ quando a coluna existir; por
      // ora não são persistidos — sinalizado para não dar a impressão de perda.
    },
  };
}

export function conviteAdapter(db: PrismaClient = prisma): ConvitePort {
  return {
    async resolverLink(conviteLinkId) {
      const link = await db.conviteLink.findUnique({
        where: { id: conviteLinkId },
        select: { id: true, contaId: true, estado: true, origemLabel: true },
      });
      if (!link || link.estado !== "ativo") return null;
      return {
        contaId: link.contaId,
        conviteLinkId: link.id,
        origemLabel: link.origemLabel,
      };
    },

    async escolherConvite(conviteLinkId) {
      // Escolha minimalista do MELHOR grupo elegível: dentre os grupos do link
      // com invite cache VÁLIDO, o de maior espaço estimado (menos cheio). A
      // reserva otimista/contagem viva é do roteador-de-convite (fora daqui).
      const candidatos = await db.conviteLinkGrupo.findMany({
        where: {
          conviteLinkId,
          grupo: {
            estado: "ativo",
            inviteCache: { is: { valido: true } },
          },
        },
        orderBy: { espacoEstimado: "desc" },
        select: {
          grupoId: true,
          grupo: { select: { inviteCache: { select: { inviteCode: true } } } },
        },
        take: 1,
      });
      const escolhido = candidatos[0];
      const code = escolhido?.grupo.inviteCache?.inviteCode;
      if (!escolhido || !code) return null;
      return { grupoId: escolhido.grupoId, inviteCode: code };
    },

    async gravarCaptacao(ev) {
      await withConta(
        ev.contaId,
        (tx) =>
          tx.conviteCliqueEvento.create({
            data: {
              contaId: ev.contaId,
              conviteLinkId: ev.conviteLinkId,
              origemLabel: ev.origemLabel ?? null,
              ts: ev.ts,
              roteadoParaGrupoId: ev.roteadoParaGrupoId,
              semGrupoElegivel: ev.semGrupoElegivel,
            },
          }),
        db,
      );
    },
  };
}
