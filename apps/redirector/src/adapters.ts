// REDIRECTOR — adapters Prisma das portas do domínio (sob RLS withConta).
//
// Cada adapter abre sua transação por chamada (stateless). A RLS exige
// `app.account_id` setado, mas o redirector é PÚBLICO: o clicante não traz conta.
// A conta vem dos próprios registros — resolvemos o wrapper/link primeiro num
// contexto que enxergue TODAS as contas (não há multi-tenant de leitura aqui:
// o slug/par é global). Decisão: para a leitura de resolução usamos o prisma
// cru (sem withConta) — são tabelas de tracking append-only, sem segredo de
// negócio, e a chave já é única globalmente. A GRAVAÇÃO do evento roda dentro de
// withConta(conta_resolvida) p/ respeitar a policy de INSERT.

import { prisma, withAccount, type PrismaClient } from "@divulga/db";
import type { ClickPort, WrapperPort } from "@divulga/domain/redirect";
import { Router, type InviteTransportReader } from "@divulga/domain";

export function wrapperAdapter(db: PrismaClient = prisma): WrapperPort {
  return {
    async resolve(slug) {
      // Resolução PÚBLICA pelo slug (= id, PK). Prisma cru (sem withConta): o
      // clicante não traz conta e o slug é global/inadivinhável — seguindo o
      // mesmo padrão de resolverContaDoLink. A conta sai do próprio wrapper.
      const w = await db.redirectWrapper.findUnique({
        where: { id: slug },
        select: { accountId: true, batchId: true, groupId: true, destination: true },
      });
      return w ?? null;
    },
  };
}

export function cliqueAdapter(db: PrismaClient = prisma): ClickPort {
  return {
    async saveProduct(ev) {
      // APPEND-ONLY: create puro (nunca upsert) → 2 cliques = 2 linhas.
      await withAccount(
        ev.accountId,
        (tx) =>
          tx.clickEvent.create({
            data: {
              accountId: ev.accountId,
              batchId: ev.batchId,
              groupId: ev.groupId,
              ts: ev.ts,
              type: "product",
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

// NOTA: o antigo `conviteAdapter` (ConvitePort read-only: escolherConvite por
// findMany ordenado, sem reserva) foi SUBSTITUÍDO pelo Roteador real abaixo —
// reserva otimista + decremento + re-rota + registro do clique (DesfechoRoteamento).
// O handler de domínio `registrarCliqueConvite`/`ConvitePort` segue em
// @divulga/domain/redirect p/ quem quiser a borda pura; o redirector chama o
// Roteador direto na rota /c (server.ts).

// ─── ROTEADOR REAL (C14b) ────────────────────────────────────────────────────
//
// O redirector é PÚBLICO e stateless — NÃO tem registry de chips vivos, então
// nunca pode abrir socket Baileys p/ ler invite code. Por isso o Roteador roda
// aqui CACHE-ONLY: lê só `grupo_invite_cache` (populado pelo scheduler C14a no
// worker); o leitor ao-vivo SEMPRE rejeita → quando o cache falta/expira, o grupo
// vira inelegível e o roteador re-rota p/ o próximo (comportamento correto:
// capacidade só conta com code fresco). A reserva otimista (decremento atômico) e
// o registro do clique ficam no próprio Roteador. (DESIGN C14b)

/** Leitor que NÃO fala com o zap (redirector público). Força inelegível no miss. */
const leitorCacheOnly: InviteTransportReader = {
  async readInviteCode() {
    throw new Error("redirector é cache-only (sem chip admin no processo público)");
  },
  async readMemberCount() {
    throw new Error("redirector é cache-only (sem chip admin no processo público)");
  },
};

/**
 * Roteador cache-only do redirector. `inviteTtlMs` alinhado ao scheduler C14a
 * (24h): o clique normalmente acerta o cache e nunca chama o leitor ao-vivo.
 */
export function criarRoteador(db: PrismaClient = prisma): Router {
  return new Router({
    db,
    transport: leitorCacheOnly,
    inviteTtlMs: 24 * 60 * 60 * 1000,
  });
}

/**
 * Resolve a conta + estado de um convite_link com PRISMA CRU (sem withConta): o
 * clicante não traz conta, e o slug é global. O `Roteador.rotear` abre o
 * `withConta(contaId)` por dentro p/ a reserva + INSERT do clique sob RLS.
 * // WIRE-PROD: confirmar que a policy de convite_link_grupo/grupo_invite_cache
 * permite o `SELECT ... FOR UPDATE` sob app.account_id=contaId (a reserva otimista
 * depende do row-lock funcionar sob RLS).
 */
export async function resolverContaDoLink(
  inviteLinkId: string,
  db: PrismaClient = prisma,
): Promise<{ accountId: string; sourceLabel: string | null } | null> {
  const link = await db.inviteLink.findUnique({
    where: { id: inviteLinkId },
    select: { accountId: true, state: true, sourceLabel: true },
  });
  if (!link || link.state !== "active") return null;
  return { accountId: link.accountId, sourceLabel: link.sourceLabel };
}
