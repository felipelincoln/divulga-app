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

import { Prisma, withAccount } from "@divulga/db";
import type { PrismaClient } from "@divulga/db";
import type { Job } from "@divulga/contracts";

import { cooldownCycle } from "../producers/ids.js";
import { jobRow } from "../producers/pipeline.js";
import { deriveForcedSeq, forcedJobId } from "./ids.js";

export interface ForceDeps {
  db: PrismaClient;
  /** Relógio injetável (testes determinísticos). Default = new Date(). */
  now?: () => Date;
}

/**
 * Entrada da ação de Forçar — um (produto canônico × grupo) específico de uma
 * campanha, já resolvido e com o post montado pelo chamador (Controles não monta
 * nem resolve: ele ACIONA). O `post` é o envelope tipado já renderizado.
 */
export interface ForceInput {
  accountId: string;
  campaignId: string;
  /** Link cru forçado (auditoria). */
  rawLink: string;
  canonicalProductId: string;
  groupId: string;
  /** Idempotency-key da AÇÃO de forçar (vinda do cliente). Deriva o forcado_seq. */
  idempotencyKey: string;
  /** Quem forçou (auditoria). */
  who: string;
  /** Post já montado (envelope tipado). */
  post: Job["post"];
  templateVersion?: number;
  /** rate_key do pedido (campanha: = grupo). */
  rateKey: string;
  /** Política de disparo da campanha (ausente = passagem-livre). */
  blastPolicy?: Job["blast_policy"];
  /** Duração do cooldown vigente (p/ derivar o ciclo). Default 12h. */
  cooldownDurationMs?: number;
}

export type ForceResult =
  | {
      result: "forced";
      jobId: string;
      forcedSeq: string;
      /** true se a ação já existia (double-click) — pedido reusado, sem dobrar. */
      alreadyExisted: boolean;
    }
  | {
      result: "blocked";
      reason: "original_in_flight";
    };

const DEFAULT_COOLDOWN_MS = 43_200_000; // 12h

/** Estados NÃO-terminais do pedido (original "ainda vivo"). */
const NON_TERMINAL_STATES = ["pending"] as const;

/**
 * Força o envio de um (produto × grupo). Atômico e idempotente por
 * idempotency_key. Retorna `bloqueado` se há original não-terminal em voo.
 */
export async function force(
  deps: ForceDeps,
  e: ForceInput,
): Promise<ForceResult> {
  const now = (deps.now ?? (() => new Date()))();
  const durationMs = e.cooldownDurationMs ?? DEFAULT_COOLDOWN_MS;
  const cycle = cooldownCycle(now.getTime(), durationMs);
  const forcedSeq = deriveForcedSeq(e.idempotencyKey);
  const jobId = forcedJobId({
    accountId: e.accountId,
    canonicalProductId: e.canonicalProductId,
    groupId: e.groupId,
    cycle,
    forcedSeq,
  });

  return withAccount(
    e.accountId,
    async (tx) => {
      // (0) IDEMPOTÊNCIA da ação: se esta idempotency_key já gerou um acao_forcar,
      //     o pedido já foi emitido — retorna o mesmo id sem dobrar.
      const alreadyForced = await tx.forceAction.findUnique({
        where: {
          accountId_idempotencyKey: {
            accountId: e.accountId,
            idempotencyKey: e.idempotencyKey,
          },
        },
        select: { forcedSeq: true },
      });
      if (alreadyForced) {
        return {
          result: "forced" as const,
          jobId,
          forcedSeq: alreadyForced.forcedSeq,
          alreadyExisted: true,
        };
      }

      // (1) BLOQUEIO por original em voo: há pedido ORIGINAL (forcado_seq='')
      //     ainda NÃO-terminal p/ (produto × grupo × ciclo)? A reserva normal
      //     guarda o id_pedido do original; checamos o estado desse pedido.
      const originalReservation = await tx.cooldownReservation.findUnique({
        where: {
          accountId_canonicalProductId_groupId_cooldownCycle_forcedSeq: {
            accountId: e.accountId,
            canonicalProductId: e.canonicalProductId,
            groupId: e.groupId,
            cooldownCycle: cycle,
            forcedSeq: "",
          },
        },
        select: { jobId: true },
      });
      if (originalReservation) {
        const original = await tx.job.findUnique({
          where: { jobId: originalReservation.jobId },
          select: { state: true },
        });
        if (
          original &&
          (NON_TERMINAL_STATES as readonly string[]).includes(original.state)
        ) {
          return { result: "blocked" as const, reason: "original_in_flight" as const };
        }
      }

      // (2) RESERVA-FORÇADA própria — INSERT ON CONFLICT DO NOTHING com o
      //     discriminador (forcado_seq != ''). Convive com a reserva normal.
      await tx.$executeRaw`
        INSERT INTO reservation_cooldown
          (account_id, canonical_product_id, group_id, cooldown_cycle, forced_seq,
           job_id, state, created_at, updated_at)
        VALUES (${e.accountId}, ${e.canonicalProductId}, ${e.groupId},
                ${cycle}, ${forcedSeq}, ${jobId},
                'attempt'::"CooldownReservationState", ${now}, ${now})
        ON CONFLICT (account_id, canonical_product_id, group_id, cooldown_cycle, forced_seq)
        DO NOTHING
      `;

      // (3) PEDIDO + OUTBOX na MESMA TX (idempotente por id_pedido).
      const envelope: Job = {
        job_id: jobId,
        account_id: e.accountId as Job["account_id"],
        group_id: e.groupId as Job["group_id"],
        source: { type: "campaign", campaign_id: e.campaignId as never },
        batch_id: e.campaignId as Job["batch_id"],
        rate_key: e.rateKey as Job["rate_key"],
        post: e.post,
        template_version: e.templateVersion,
        ...(e.blastPolicy ? { blast_policy: e.blastPolicy } : {}),
      };
      await tx.job.createMany({
        data: [jobRow(envelope, now)],
        skipDuplicates: true,
      });
      await tx.outbox.createMany({
        data: [
          {
            accountId: e.accountId,
            jobId,
            payload: envelope as unknown as Prisma.InputJsonValue,
            deliveredToQueue: false,
          },
        ],
        skipDuplicates: true,
      });

      // (4) AUDITORIA acao_forcar — única por (conta × idempotency_key). É a
      //     barreira durável da idempotência: a checagem (0) a lê na volta.
      await tx.forceAction.create({
        data: {
          accountId: e.accountId,
          campaignId: e.campaignId,
          rawLink: e.rawLink,
          canonicalProductId: e.canonicalProductId,
          groupId: e.groupId,
          idempotencyKey: e.idempotencyKey,
          forcedSeq,
          who: e.who,
          when: now,
          createdAt: now,
        },
      });

      return {
        result: "forced" as const,
        jobId,
        forcedSeq,
        alreadyExisted: false,
      };
    },
    deps.db,
  );
}
