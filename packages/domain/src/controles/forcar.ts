// CONTROLES §1 — FORÇAR ENVIO. controles.md §"Forçar envio" / campanha.md §Forçar.
//
// Override EXPLÍCITO e AUDITADO, por link: manda divulgar um (produto × grupo)
// que seria barrado pelo cooldown/dedup da campanha. A ação MORA na campanha (é
// quem deduplica): Controles pede à campanha p/ pular a checagem de cooldown e
// emitir um pedido com o discriminador de força (`forcado_seq`) no id_pedido.
//
// Garantias travadas:
//  - id DISTINTO: forcado_seq no id_pedido ⇒ escapa da reserva-tentativa normal e
//    sai como envio novo (idPedidoForcado != idPedidoCampanha do mesmo ciclo).
//  - NÃO DOBRA: forcado_seq = hash(idempotency_key) ⇒ double-click no mesmo Forçar
//    reusa o mesmo id_pedido; a fila faz upsert idempotente. A auditoria
//    acao_forcar é única por (conta × idempotency_key) ⇒ replay = no-op.
//  - BLOQUEIO por original em voo: se há pedido ORIGINAL (forcado_seq='') ainda
//    NÃO-TERMINAL p/ (produto × grupo × ciclo), o force é recusado ("já há um
//    envio a caminho") — evita duas entregas quase simultâneas.
//  - SÓ CAMPANHA: o disparo rápido não tem cooldown/dedup p/ furar — Forçar não
//    se aplica a ele (não há rota de força no disparo).
//  - Reserva própria: o pedido forçado grava sua reserva_cooldown com o
//    discriminador (forcado_seq != ''), que convive com a reserva normal sem
//    colidir. Confirmar/reabrir essa reserva ao ENTREGAR é o handler de feedback
//    da campanha (mesma regra do ciclo normal) — fora do escopo de Controles.
//
// Tudo (reserva-forçada + pedido + outbox + acao_forcar) numa ÚNICA TX por grupo:
// nunca reserva-fantasma nem auditoria-sem-pedido; o relay (§4) deposita à fila.

import { Prisma, withConta } from "@divulga/db";
import type { PrismaClient } from "@divulga/db";
import type { Pedido } from "@divulga/contracts";

import { cicloCooldown } from "../producers/ids.js";
import { pedidoRow } from "../producers/pipeline.js";
import { derivarForcadoSeq, idPedidoForcado } from "./ids.js";

export interface ForcarDeps {
  db: PrismaClient;
  /** Relógio injetável (testes determinísticos). Default = new Date(). */
  now?: () => Date;
}

/**
 * Entrada da ação de Forçar — um (produto canônico × grupo) específico de uma
 * campanha, já resolvido e com o post montado pelo chamador (Controles não monta
 * nem resolve: ele ACIONA). O `post` é o envelope tipado já renderizado.
 */
export interface ForcarEntrada {
  contaId: string;
  campanhaId: string;
  /** Link cru forçado (auditoria). */
  linkCru: string;
  produtoCanonicoId: string;
  grupoId: string;
  /** Idempotency-key da AÇÃO de forçar (vinda do cliente). Deriva o forcado_seq. */
  idempotencyKey: string;
  /** Quem forçou (auditoria). */
  quem: string;
  /** Post já montado (envelope tipado). */
  post: Pedido["post"];
  templateVersion?: number;
  /** rate_key do pedido (campanha: = grupo). */
  rateKey: string;
  /** Política de disparo da campanha (ausente = passagem-livre). */
  politicaDisparo?: Pedido["politica_disparo"];
  /** Duração do cooldown vigente (p/ derivar o ciclo). Default 12h. */
  cooldownDuracaoMs?: number;
}

export type ForcarResultado =
  | {
      resultado: "forcado";
      idPedido: string;
      forcadoSeq: string;
      /** true se a ação já existia (double-click) — pedido reusado, sem dobrar. */
      jaExistia: boolean;
    }
  | {
      resultado: "bloqueado";
      motivo: "original_em_voo";
    };

const COOLDOWN_PADRAO_MS = 43_200_000; // 12h

/** Estados NÃO-terminais do pedido (original "ainda vivo"). */
const ESTADOS_NAO_TERMINAIS = ["pendente"] as const;

/**
 * Força o envio de um (produto × grupo). Atômico e idempotente por
 * idempotency_key. Retorna `bloqueado` se há original não-terminal em voo.
 */
export async function forcar(
  deps: ForcarDeps,
  e: ForcarEntrada,
): Promise<ForcarResultado> {
  const agora = (deps.now ?? (() => new Date()))();
  const duracaoMs = e.cooldownDuracaoMs ?? COOLDOWN_PADRAO_MS;
  const ciclo = cicloCooldown(agora.getTime(), duracaoMs);
  const forcadoSeq = derivarForcadoSeq(e.idempotencyKey);
  const idPedido = idPedidoForcado({
    contaId: e.contaId,
    produtoCanonicoId: e.produtoCanonicoId,
    grupoId: e.grupoId,
    ciclo,
    forcadoSeq,
  });

  return withConta(
    e.contaId,
    async (tx) => {
      // (0) IDEMPOTÊNCIA da ação: se esta idempotency_key já gerou um acao_forcar,
      //     o pedido já foi emitido — retorna o mesmo id sem dobrar.
      const jaForcado = await tx.acaoForcar.findUnique({
        where: {
          contaId_idempotencyKey: {
            contaId: e.contaId,
            idempotencyKey: e.idempotencyKey,
          },
        },
        select: { forcadoSeq: true },
      });
      if (jaForcado) {
        return {
          resultado: "forcado" as const,
          idPedido,
          forcadoSeq: jaForcado.forcadoSeq,
          jaExistia: true,
        };
      }

      // (1) BLOQUEIO por original em voo: há pedido ORIGINAL (forcado_seq='')
      //     ainda NÃO-terminal p/ (produto × grupo × ciclo)? A reserva normal
      //     guarda o id_pedido do original; checamos o estado desse pedido.
      const reservaOriginal = await tx.reservaCooldown.findUnique({
        where: {
          contaId_produtoCanonicoId_grupoId_cicloCooldown_forcadoSeq: {
            contaId: e.contaId,
            produtoCanonicoId: e.produtoCanonicoId,
            grupoId: e.grupoId,
            cicloCooldown: ciclo,
            forcadoSeq: "",
          },
        },
        select: { idPedido: true },
      });
      if (reservaOriginal) {
        const original = await tx.pedido.findUnique({
          where: { idPedido: reservaOriginal.idPedido },
          select: { estado: true },
        });
        if (
          original &&
          (ESTADOS_NAO_TERMINAIS as readonly string[]).includes(original.estado)
        ) {
          return { resultado: "bloqueado" as const, motivo: "original_em_voo" as const };
        }
      }

      // (2) RESERVA-FORÇADA própria — INSERT ON CONFLICT DO NOTHING com o
      //     discriminador (forcado_seq != ''). Convive com a reserva normal.
      await tx.$executeRaw`
        INSERT INTO reserva_cooldown
          (conta_id, produto_canonico_id, grupo_id, ciclo_cooldown, forcado_seq,
           id_pedido, estado, criado_em, atualizado_em)
        VALUES (${e.contaId}, ${e.produtoCanonicoId}, ${e.grupoId},
                ${ciclo}, ${forcadoSeq}, ${idPedido},
                'tentativa'::"ReservaCooldownEstado", ${agora}, ${agora})
        ON CONFLICT (conta_id, produto_canonico_id, grupo_id, ciclo_cooldown, forcado_seq)
        DO NOTHING
      `;

      // (3) PEDIDO + OUTBOX na MESMA TX (idempotente por id_pedido).
      const envelope: Pedido = {
        id_pedido: idPedido,
        conta_id: e.contaId as Pedido["conta_id"],
        grupo_id: e.grupoId as Pedido["grupo_id"],
        origem: { tipo: "campanha", campanha_id: e.campanhaId as never },
        batch_id: e.campanhaId as Pedido["batch_id"],
        rate_key: e.rateKey as Pedido["rate_key"],
        post: e.post,
        template_version: e.templateVersion,
        ...(e.politicaDisparo ? { politica_disparo: e.politicaDisparo } : {}),
      };
      await tx.pedido.createMany({
        data: [pedidoRow(envelope, agora)],
        skipDuplicates: true,
      });
      await tx.outbox.createMany({
        data: [
          {
            contaId: e.contaId,
            idPedido,
            payload: envelope as unknown as Prisma.InputJsonValue,
            entregueAFila: false,
          },
        ],
        skipDuplicates: true,
      });

      // (4) AUDITORIA acao_forcar — única por (conta × idempotency_key). É a
      //     barreira durável da idempotência: a checagem (0) a lê na volta.
      await tx.acaoForcar.create({
        data: {
          contaId: e.contaId,
          campanhaId: e.campanhaId,
          linkCru: e.linkCru,
          produtoCanonicoId: e.produtoCanonicoId,
          grupoId: e.grupoId,
          idempotencyKey: e.idempotencyKey,
          forcadoSeq,
          quem: e.quem,
          quando: agora,
          criadoEm: agora,
        },
      });

      return {
        resultado: "forcado" as const,
        idPedido,
        forcadoSeq,
        jaExistia: false,
      };
    },
    deps.db,
  );
}
