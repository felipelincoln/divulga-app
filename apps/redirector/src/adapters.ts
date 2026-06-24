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
import type { CliquePort, WrapperPort } from "@divulga/domain/redirect";
import { Roteador, type LeitorConviteTransporte } from "@divulga/domain";

export function wrapperAdapter(db: PrismaClient = prisma): WrapperPort {
  return {
    async resolver(slug) {
      // Resolução PÚBLICA pelo slug (= id, PK). Prisma cru (sem withConta): o
      // clicante não traz conta e o slug é global/inadivinhável — seguindo o
      // mesmo padrão de resolverContaDoLink. A conta sai do próprio wrapper.
      const w = await db.redirectWrapper.findUnique({
        where: { id: slug },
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
const leitorCacheOnly: LeitorConviteTransporte = {
  async lerInviteCode() {
    throw new Error("redirector é cache-only (sem chip admin no processo público)");
  },
  async lerContagemMembros() {
    throw new Error("redirector é cache-only (sem chip admin no processo público)");
  },
};

/**
 * Roteador cache-only do redirector. `inviteTtlMs` alinhado ao scheduler C14a
 * (24h): o clique normalmente acerta o cache e nunca chama o leitor ao-vivo.
 */
export function criarRoteador(db: PrismaClient = prisma): Roteador {
  return new Roteador({
    db,
    transporte: leitorCacheOnly,
    inviteTtlMs: 24 * 60 * 60 * 1000,
  });
}

/**
 * Resolve a conta + estado de um convite_link com PRISMA CRU (sem withConta): o
 * clicante não traz conta, e o slug é global. O `Roteador.rotear` abre o
 * `withConta(contaId)` por dentro p/ a reserva + INSERT do clique sob RLS.
 * // WIRE-PROD: confirmar que a policy de convite_link_grupo/grupo_invite_cache
 * permite o `SELECT ... FOR UPDATE` sob app.conta_id=contaId (a reserva otimista
 * depende do row-lock funcionar sob RLS).
 */
export async function resolverContaDoLink(
  conviteLinkId: string,
  db: PrismaClient = prisma,
): Promise<{ contaId: string; origemLabel: string | null } | null> {
  const link = await db.conviteLink.findUnique({
    where: { id: conviteLinkId },
    select: { contaId: true, estado: true, origemLabel: true },
  });
  if (!link || link.estado !== "ativo") return null;
  return { contaId: link.contaId, origemLabel: link.origemLabel };
}
