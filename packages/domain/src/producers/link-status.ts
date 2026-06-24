// PRODUCERS §2 — CAMPANHA_LINK_STATUS + reação MONOTÔNICA.
//
// campanha_link_status é o log por LINK de entrada (1 mensagem do grupo de
// entrada). Agrega o fan-out por todos os grupos (NÃO tem grupo_id).
//
// Reação no grupo de entrada: ⌛ ao receber → ✅/⚠️/❌ no desfecho, MONOTÔNICA
// (nunca regride). A monotonicidade é garantida por um UPDATE com guarda CAS
// `reacao_aplicada = 'ampulheta'`: só sai de ⌛ UMA vez; o primeiro desfecho
// terminal vence. O `apply react` do WhatsApp é best-effort PÓS-commit.

import { withConta } from "@divulga/db";
import type { PrismaClient } from "@divulga/db";

import type { ProcessarLinkResultado } from "./tipos.js";

export interface LinkStatusDeps {
  db: PrismaClient;
  now?: () => Date;
}

/**
 * Ao receber o link (ingestão), ANTES do pipeline: cria a linha
 * {status: recebido, reacaoAplicada: ampulheta}. A aplicação do react ⌛ no
 * WhatsApp é responsabilidade da borda (best-effort), com a `key` guardada aqui.
 */
export async function abrirLinkStatus(
  deps: LinkStatusDeps,
  args: {
    contaId: string;
    campanhaId: string;
    messageId: string;
    key: unknown;
    linkCru: string;
  },
): Promise<string> {
  const agora = (deps.now ?? (() => new Date()))();
  return withConta(
    args.contaId,
    async (tx) => {
      const row = await tx.campanhaLinkStatus.create({
        data: {
          contaId: args.contaId,
          campanhaId: args.campanhaId,
          messageId: args.messageId,
          key: args.key as never,
          linkCru: args.linkCru,
          status: "recebido",
          reacaoAplicada: "ampulheta",
          criadoEm: agora,
        },
        select: { id: true },
      });
      return row.id;
    },
    deps.db,
  );
}

/** Reação alvo derivada dos contadores do fan-out. */
export type ReacaoFinal = "check" | "warn" | "x";

/**
 * SEMEAR a contagem esperada — substitui o fechamento PRECOCE no depósito.
 *
 * O link status já nasce `recebido`/⌛ em `abrirLinkStatus`. Ao terminar o
 * fan-out (mas ANTES de qualquer terminal de envio), em vez de `fecharLinkStatusFanout`
 * fixar ✅/⚠️/❌, esta função só registra quantos grupos GERARAM pedido
 * (`gruposEsperados = r.gruposDisparados`) e marca `em_andamento`/⌛. O fechamento
 * real acontece por agregação no terminal (`contabilizarTerminalCampanha`).
 *
 * `cicloCooldown` ancora a linha p/ o handler terminal resolver por
 * (campanhaId × produtoCanonicoId × ciclo) — todo pedido do link compartilha
 * produto+ciclo. Sem ele, o terminal não acha a linha p/ contabilizar.
 *
 * BORDA DE FECHAMENTO IMEDIATO (nada para esperar): se `gruposDisparados === 0`
 * NÃO há pedido terminal vindo, então fixamos o terminal já aqui via o mapa atual
 * (`transicaoFanout`): link inválido/sem cobertura → ❌; todos em cooldown → ⚠️.
 * Devolve a reação fixada agora (p/ a borda aplicar no WhatsApp) ou `null` se a
 * linha continua ⌛ aguardando os terminais.
 */
export async function semearContagemLinkStatus(
  deps: LinkStatusDeps,
  linkStatusId: string,
  contaId: string,
  r: ProcessarLinkResultado,
  ciclo: bigint | null,
): Promise<ReacaoFinal | null> {
  const agora = (deps.now ?? (() => new Date()))();

  // erro_transitorio mantém ⌛: nada a semear nem a fixar (reagendável).
  if (r.desfecho === "erro_transitorio") return null;

  // Sem grupo disparado → não haverá terminal: fecha já (❌ ou ⚠️).
  if (r.gruposDisparados === 0) {
    return fecharLinkStatusFanout(deps, linkStatusId, contaId, r);
  }

  // Há grupos com pedido em voo → marca em_andamento e semeia a contagem
  // esperada + produto/ciclo p/ o handler terminal casar. CAS em ampulheta
  // garante que só seja semeado uma vez (idempotente p/ replay do fan-out).
  await withConta(
    contaId,
    (tx) => tx.$executeRaw`
      UPDATE campanha_link_status
      SET status = 'em_andamento'::"LinkStatus",
          grupos_esperados = ${r.gruposDisparados},
          grupos_terminais = 0,
          grupos_entregues = 0,
          produto_canonico_id = COALESCE(produto_canonico_id, ${r.produtoCanonicoId ?? null}),
          ciclo_cooldown = ${ciclo},
          atualizado_em = ${agora}
      WHERE id = ${linkStatusId}
        AND reacao_aplicada = 'ampulheta'
    `,
    deps.db,
  );
  return null; // continua ⌛: o terminal fecha por agregação.
}

interface Transicao {
  status: "concluido" | "parcial" | "nao_disparou" | "recebido";
  reacao: "ampulheta" | "check" | "warn" | "x";
  motivo?: string;
}

/** Mapa de transição (do DESIGN §2). */
export function transicaoFanout(r: ProcessarLinkResultado): Transicao {
  if (r.desfecho === "erro_transitorio") {
    // permanece ⌛ — o link fica reagendável.
    return { status: "recebido", reacao: "ampulheta" };
  }
  if (r.desfecho === "link_invalido" || r.gruposEsperados === 0) {
    return { status: "nao_disparou", reacao: "x", motivo: "link inválido ou sem cobertura" };
  }
  if (r.gruposDisparados === r.gruposEsperados && r.gruposDisparados > 0) {
    return { status: "concluido", reacao: "check" };
  }
  if (r.gruposDisparados > 0) {
    return { status: "parcial", reacao: "warn", motivo: "parte dos grupos disparou" };
  }
  // gruposDisparados == 0 mas havia esperados (todos em cooldown) → ⚠️.
  return { status: "parcial", reacao: "warn", motivo: "todos os grupos em cooldown" };
}

/**
 * Após o fan-out: fixa status/reação no link status, MONOTÔNICO. O UPDATE só
 * sai de ⌛ uma vez (guarda CAS reacao_aplicada='ampulheta'), então o primeiro
 * desfecho terminal vence e nunca regride. Devolve a reação aplicada agora (ou
 * `null` se já estava terminal / continua ⌛) p/ a borda decidir o `apply react`.
 */
export async function fecharLinkStatusFanout(
  deps: LinkStatusDeps,
  linkStatusId: string,
  contaId: string,
  r: ProcessarLinkResultado,
): Promise<ReacaoFinal | null> {
  const agora = (deps.now ?? (() => new Date()))();
  const t = transicaoFanout(r);

  // erro_transitorio mantém ⌛: nada a fixar.
  if (t.reacao === "ampulheta") return null;

  return withConta(
    contaId,
    async (tx) => {
      const upd = await tx.$executeRaw`
        UPDATE campanha_link_status
        SET status = ${t.status}::"LinkStatus",
            reacao_aplicada = ${t.reacao}::"ReacaoAplicada",
            motivo = ${t.motivo ?? null},
            grupos_esperados = ${r.gruposEsperados},
            grupos_terminais = ${r.gruposDisparados},
            atualizado_em = ${agora}
        WHERE id = ${linkStatusId}
          AND reacao_aplicada = 'ampulheta'
      `;
      // upd === 1 → fixamos agora (devolve a reação p/ aplicar no WhatsApp).
      // upd === 0 → já terminal (idempotente) ou linha inexistente.
      return upd > 0 ? (t.reacao as ReacaoFinal) : null;
    },
    deps.db,
  );
}
