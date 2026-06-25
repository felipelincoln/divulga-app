// CONTROLES §2 — REVERTER. controles.md §"Reverter".
//
// Desfaz um LOTE inteiro por batch_id (= campanha_id OU disparo_id): cancela o
// que ainda não saiu e revoga (apaga p/ todos) o que já saiu — best-effort,
// dentro da janela do WhatsApp. Controles ACIONA pelo contrato, nunca por dentro:
//   - ainda não despachado → Fila.cancelar(batch_id) (CAS pendente→nao_entregue +
//     tombstone). O que estava `em_lease`/terminal a fila IGNORA.
//   - já enviado (ack)     → Transport.revoke(jid, messageId) pelos messageIds do
//     mapa de despacho.
//   - em voo (send_chamado sem ack, "despacho_incerto") → marca REVOGAR-AO-CONFIRMAR:
//     quando o ack/messageId chega, o revoke dispara automático (revogarAoConfirmar).
//     O pedido permanece no relatório ("revogacao_pendente") — nunca some calado.
//
// IDEMPOTENTE por batch_id: o lote_reverter é único por (conta × batch_id). Re-
// disparar é seguro — revogar pedido já não-despachável é no-op, e revoke de
// mensagem já apagada é no-op/best-effort que o transporte absorve. O relatório
// separa "fora_da_janela" (WhatsApp recusou) de "nao_acionavel" (nem deu p/ tentar
// — fila indisponível / número deslogado).
//
// NOTA DE PERSISTÊNCIA (sem tabela nova): a marca de "revogar-ao-confirmar" mora
// no PRÓPRIO relatório do lote_reverter (item desfecho="revogacao_pendente" com os
// dados de revoke embutidos). revogarAoConfirmar varre os lotes em busca do
// pedido e, ao revogar, reescreve o item como "revogado"/"fora_da_janela" —
// idempotente (item já resolvido = no-op).

import { withAccount } from "@divulga/db";
import type { PrismaClient } from "@divulga/db";
import type { Cancellation, Jid, MessageId, Transport } from "@divulga/contracts";

import { NOTIF_NOOP, type NotificationsPort } from "../notificacoes/port.js";

export interface RevertDeps {
  db: PrismaClient;
  queue: {
    cancel(
      accountId: string,
      target: Cancellation,
    ): Promise<{ cancelled: string[]; ignored: string[] }>;
  };
  /**
   * Resolve o Transport do número que despachou (só ele pode revogar). Devolve
   * null se esse número está indisponível/deslogado (→ "nao_acionavel").
   */
  transportByChip: (chipId: string) => Transport | null;
  /** Resolve o jid do grupo de um pedido (destino do revoke). */
  groupJid: (groupId: string) => Promise<string | null>;
  /**
   * Porta de notificações (efeito colateral aditivo). Default = no-op. Emite
   * `reverter_parcial` (entidade=lote/batch_id) quando o relatório tem item(s)
   * que NÃO puderam ser revertidos — "fora_da_janela" (WhatsApp recusou) ou
   * "nao_acionavel" (nem deu p/ tentar). Best-effort.
   *
   * NOTIF: "revogacao_pendente" do relatório NÃO tem tipo no catálogo dos 12
   * (o doc o marca info/"resolve sozinho"); ele já vive durável no item do lote
   * e se resolve em `revogarAoConfirmar`. Sem emissor aqui por ora.
   */
  notif?: NotificationsPort;
  now?: () => Date;
}

/** Desfecho por pedido no relatório do lote. */
export type RevertOutcome =
  | "cancelled" // pendente → nao_entregue (tombstone)
  | "revoked" // já enviado, revoke aceito dentro da janela
  | "out_of_window" // tentou apagar e o WhatsApp recusou
  | "not_actionable" // nem deu p/ tentar (fila/transporte indisponível, número deslogado)
  | "revocation_pending"; // em voo: revogar-ao-confirmar marcado

export interface ReportItem {
  jobId: string;
  outcome: RevertOutcome;
  /** Dados de revoke embutidos — presentes p/ itens pendentes (revogar-ao-confirmar). */
  chipId?: string;
  messageId?: string;
  groupId?: string;
}

export interface RevertResult {
  batchId: string;
  report: ReportItem[];
  /** true se o lote já existia (re-disparo idempotente) — relatório reutilizado. */
  idempotent: boolean;
}

interface BatchDispatch {
  jobId: string;
  chipId: string;
  messageId: string;
  groupId: string;
  sendCalled: boolean;
  ackReceived: boolean;
  state: string;
  subState: string | null;
}

/**
 * Reverte um lote inteiro por batch_id. Idempotente: se já há lote_reverter p/
 * este batch_id, devolve o relatório existente sem reexecutar efeitos.
 */
export async function revert(
  deps: RevertDeps,
  accountId: string,
  batchId: string,
): Promise<RevertResult> {
  const now = (deps.now ?? (() => new Date()))();

  // (0) IDEMPOTÊNCIA por batch_id: lote já existe? Devolve o relatório gravado.
  const existing = await withAccount(
    accountId,
    (tx) =>
      tx.revertBatch.findUnique({
        where: { accountId_batchId: { accountId, batchId } },
        select: { report: true },
      }),
    deps.db,
  );
  if (existing) {
    return {
      batchId,
      report: existing.report as unknown as ReportItem[],
      idempotent: true,
    };
  }

  // (1) CANCELA o que ainda não despachou — Fila.cancelar(batch_id). A fila faz o
  //     CAS pendente→nao_entregue + tombstone; em_lease/terminal vira "ignorado".
  let cancelled: string[] = [];
  let queueDown = false;
  try {
    const r = await deps.queue.cancel(accountId, {
      type: "batch_id",
      batch_id: batchId as never,
    });
    cancelled = r.cancelled;
  } catch {
    // Fila indisponível: não conseguimos cancelar nem saber o estado pela fila.
    queueDown = true;
  }
  const cancelSet = new Set(cancelled);

  // (2) LÊ o universo de despachos + estado do pedido do lote (mapa
  //     id_pedido↔messageId↔chip↔grupo). Junta pelo batch_id no despacho.
  const dispatches = await withAccount(
    accountId,
    (tx) => tx.$queryRaw<BatchDispatch[]>`
      SELECT d.id_pedido       AS "idPedido",
             d.chip_id         AS "chipId",
             d.message_id      AS "messageId",
             p.grupo_id        AS "grupoId",
             d.send_chamado    AS "sendChamado",
             d.ack_recebido    AS "ackRecebido",
             p.estado          AS "estado",
             p.sub_estado      AS "subEstado"
      FROM despacho d
      JOIN pedido p ON p.id_pedido = d.id_pedido
      WHERE d.conta_id = ${accountId} AND d.batch_id = ${batchId}
    `,
    deps.db,
  );

  const report: ReportItem[] = [];

  // (3) Cancelados pela fila entram no relatório como "cancelado".
  for (const id of cancelled) {
    report.push({ jobId: id, outcome: "cancelled" });
  }

  // (4) Por despacho, classifica e aciona o revoke.
  for (const d of dispatches) {
    if (cancelSet.has(d.jobId)) continue; // já contado como cancelado.

    // em voo (despachado-sem-ack): send_chamado && !ack → revogar-ao-confirmar.
    // A marca mora no próprio item do relatório (dados de revoke embutidos).
    if (d.sendCalled && !d.ackReceived) {
      report.push({
        jobId: d.jobId,
        outcome: "revocation_pending",
        chipId: d.chipId,
        messageId: d.messageId,
        groupId: d.groupId,
      });
      continue;
    }

    // já enviado (ack recebido) → revoke por messageId pelo número que enviou.
    if (d.ackReceived) {
      const desf = await revokeNow(deps, d);
      report.push({ jobId: d.jobId, outcome: desf });
      continue;
    }

    // despacho registrado mas send NÃO chamado: o pedido não tocou o wire. Se a
    // fila não o cancelou (em_lease no momento do cancel, ou fila caiu), é
    // não-acionável via revoke — o lote é best-effort e reporta honestamente.
    report.push({ jobId: d.jobId, outcome: "not_actionable" });
  }
  void queueDown;

  // (5) GRAVA o lote_reverter — barreira durável da idempotência por batch_id.
  await withAccount(
    accountId,
    (tx) =>
      tx.revertBatch.create({
        data: {
          accountId,
          batchId,
          report: report as unknown as object,
          createdAt: now,
        },
      }),
    deps.db,
  );

  // (6) NOTIFICAÇÃO (efeito colateral aditivo): reversão PARCIAL — parte do lote
  //     não pôde ser desfeita (fora da janela / não acionável). Emite UMA vez por
  //     lote (entidade = batch_id). Best-effort, pós-gravação durável.
  const partial = report.some(
    (i) => i.outcome === "out_of_window" || i.outcome === "not_actionable",
  );
  if (partial) {
    const notif = deps.notif ?? NOTIF_NOOP;
    await notif.emit({ type: "revert_partial", entityRef: batchId });
  }

  return { batchId, report, idempotent: false };
}

/**
 * REVOGAR-AO-CONFIRMAR: hook chamado quando o ack/messageId de um pedido
 * "em voo" finalmente chega. Varre os lotes de reverter por um item pendente p/
 * este pedido; se houver, dispara o revoke agora e reescreve o item no relatório.
 * Idempotente: item já resolvido (não-pendente) = no-op.
 *
 * Contrapartida do "revogacao_pendente" do relatório: o ack handler do domínio
 * chips chama isto após registrar o ack do pedido.
 */
export async function revokeOnConfirm(
  deps: RevertDeps,
  accountId: string,
  jobId: string,
): Promise<RevertOutcome | null> {
  // Localiza o lote que contém um item pendente p/ este pedido.
  const batches = await withAccount(
    accountId,
    (tx) =>
      tx.revertBatch.findMany({
        where: { accountId },
        select: { id: true, batchId: true, report: true },
      }),
    deps.db,
  );

  for (const batch of batches) {
    const rel = batch.report as unknown as ReportItem[];
    const idx = rel.findIndex(
      (i) => i.jobId === jobId && i.outcome === "revocation_pending",
    );
    if (idx < 0) continue;

    const item = rel[idx]!;
    const desf = await revokeNow(deps, {
      jobId,
      chipId: item.chipId ?? "",
      messageId: item.messageId ?? "",
      groupId: item.groupId ?? "",
      sendCalled: true,
      ackReceived: true,
      state: "delivered",
      subState: null,
    });

    // Reescreve o item resolvido no relatório (idempotência: não-pendente = stop).
    rel[idx] = { jobId, outcome: desf };
    await withAccount(
      accountId,
      (tx) =>
        tx.revertBatch.update({
          where: { id: batch.id },
          data: { report: rel as unknown as object },
        }),
      deps.db,
    );
    return desf;
  }

  return null; // sem marca pendente → no-op idempotente.
}

/**
 * Dispara o revoke pelo número que despachou. Resolve o jid do grupo e o
 * transporte do chip; classifica o desfecho:
 *  - número indisponível/deslogado OU sem jid → "nao_acionavel" (nem tentou).
 *  - revoke lançou → "fora_da_janela" (WhatsApp recusou — best-effort).
 *  - revoke ok → "revogado".
 */
async function revokeNow(
  deps: RevertDeps,
  d: {
    jobId: string;
    chipId: string;
    messageId: string;
    groupId: string;
    sendCalled: boolean;
    ackReceived: boolean;
    state: string;
    subState: string | null;
  },
): Promise<RevertOutcome> {
  const transport = deps.transportByChip(d.chipId);
  if (!transport) return "not_actionable"; // só o número que enviou revoga; deslogado.

  const jid = await deps.groupJid(d.groupId);
  if (!jid) return "not_actionable";

  try {
    await transport.revoke(jid as Jid, d.messageId as MessageId);
    return "revoked";
  } catch {
    // best-effort: fora da janela / WhatsApp recusou.
    return "out_of_window";
  }
}
