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

import { withConta } from "@divulga/db";
import type { PrismaClient } from "@divulga/db";
import type { Cancelamento, Jid, MessageId, Transport } from "@divulga/contracts";

import { NOTIF_NOOP, type NotificacoesPort } from "../notificacoes/port.js";

export interface ReverterDeps {
  db: PrismaClient;
  fila: {
    cancelar(
      contaId: string,
      alvo: Cancelamento,
    ): Promise<{ cancelados: string[]; ignorados: string[] }>;
  };
  /**
   * Resolve o Transport do número que despachou (só ele pode revogar). Devolve
   * null se esse número está indisponível/deslogado (→ "nao_acionavel").
   */
  transportePorChip: (chipId: string) => Transport | null;
  /** Resolve o jid do grupo de um pedido (destino do revoke). */
  jidDoGrupo: (grupoId: string) => Promise<string | null>;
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
  notif?: NotificacoesPort;
  now?: () => Date;
}

/** Desfecho por pedido no relatório do lote. */
export type DesfechoReverter =
  | "cancelado" // pendente → nao_entregue (tombstone)
  | "revogado" // já enviado, revoke aceito dentro da janela
  | "fora_da_janela" // tentou apagar e o WhatsApp recusou
  | "nao_acionavel" // nem deu p/ tentar (fila/transporte indisponível, número deslogado)
  | "revogacao_pendente"; // em voo: revogar-ao-confirmar marcado

export interface ItemRelatorio {
  idPedido: string;
  desfecho: DesfechoReverter;
  /** Dados de revoke embutidos — presentes p/ itens pendentes (revogar-ao-confirmar). */
  chipId?: string;
  messageId?: string;
  grupoId?: string;
}

export interface ReverterResultado {
  batchId: string;
  relatorio: ItemRelatorio[];
  /** true se o lote já existia (re-disparo idempotente) — relatório reutilizado. */
  idempotente: boolean;
}

interface DespachoLote {
  idPedido: string;
  chipId: string;
  messageId: string;
  grupoId: string;
  sendChamado: boolean;
  ackRecebido: boolean;
  estado: string;
  subEstado: string | null;
}

/**
 * Reverte um lote inteiro por batch_id. Idempotente: se já há lote_reverter p/
 * este batch_id, devolve o relatório existente sem reexecutar efeitos.
 */
export async function reverter(
  deps: ReverterDeps,
  contaId: string,
  batchId: string,
): Promise<ReverterResultado> {
  const agora = (deps.now ?? (() => new Date()))();

  // (0) IDEMPOTÊNCIA por batch_id: lote já existe? Devolve o relatório gravado.
  const existente = await withConta(
    contaId,
    (tx) =>
      tx.loteReverter.findUnique({
        where: { contaId_batchId: { contaId, batchId } },
        select: { relatorio: true },
      }),
    deps.db,
  );
  if (existente) {
    return {
      batchId,
      relatorio: existente.relatorio as unknown as ItemRelatorio[],
      idempotente: true,
    };
  }

  // (1) CANCELA o que ainda não despachou — Fila.cancelar(batch_id). A fila faz o
  //     CAS pendente→nao_entregue + tombstone; em_lease/terminal vira "ignorado".
  let cancelados: string[] = [];
  let filaCaiu = false;
  try {
    const r = await deps.fila.cancelar(contaId, {
      tipo: "batch_id",
      batch_id: batchId as never,
    });
    cancelados = r.cancelados;
  } catch {
    // Fila indisponível: não conseguimos cancelar nem saber o estado pela fila.
    filaCaiu = true;
  }
  const cancelSet = new Set(cancelados);

  // (2) LÊ o universo de despachos + estado do pedido do lote (mapa
  //     id_pedido↔messageId↔chip↔grupo). Junta pelo batch_id no despacho.
  const despachos = await withConta(
    contaId,
    (tx) => tx.$queryRaw<DespachoLote[]>`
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
      WHERE d.conta_id = ${contaId} AND d.batch_id = ${batchId}
    `,
    deps.db,
  );

  const relatorio: ItemRelatorio[] = [];

  // (3) Cancelados pela fila entram no relatório como "cancelado".
  for (const id of cancelados) {
    relatorio.push({ idPedido: id, desfecho: "cancelado" });
  }

  // (4) Por despacho, classifica e aciona o revoke.
  for (const d of despachos) {
    if (cancelSet.has(d.idPedido)) continue; // já contado como cancelado.

    // em voo (despachado-sem-ack): send_chamado && !ack → revogar-ao-confirmar.
    // A marca mora no próprio item do relatório (dados de revoke embutidos).
    if (d.sendChamado && !d.ackRecebido) {
      relatorio.push({
        idPedido: d.idPedido,
        desfecho: "revogacao_pendente",
        chipId: d.chipId,
        messageId: d.messageId,
        grupoId: d.grupoId,
      });
      continue;
    }

    // já enviado (ack recebido) → revoke por messageId pelo número que enviou.
    if (d.ackRecebido) {
      const desf = await revogarAgora(deps, d);
      relatorio.push({ idPedido: d.idPedido, desfecho: desf });
      continue;
    }

    // despacho registrado mas send NÃO chamado: o pedido não tocou o wire. Se a
    // fila não o cancelou (em_lease no momento do cancel, ou fila caiu), é
    // não-acionável via revoke — o lote é best-effort e reporta honestamente.
    relatorio.push({ idPedido: d.idPedido, desfecho: "nao_acionavel" });
  }
  void filaCaiu;

  // (5) GRAVA o lote_reverter — barreira durável da idempotência por batch_id.
  await withConta(
    contaId,
    (tx) =>
      tx.loteReverter.create({
        data: {
          contaId,
          batchId,
          relatorio: relatorio as unknown as object,
          criadoEm: agora,
        },
      }),
    deps.db,
  );

  // (6) NOTIFICAÇÃO (efeito colateral aditivo): reversão PARCIAL — parte do lote
  //     não pôde ser desfeita (fora da janela / não acionável). Emite UMA vez por
  //     lote (entidade = batch_id). Best-effort, pós-gravação durável.
  const parcial = relatorio.some(
    (i) => i.desfecho === "fora_da_janela" || i.desfecho === "nao_acionavel",
  );
  if (parcial) {
    const notif = deps.notif ?? NOTIF_NOOP;
    await notif.emitir({ tipo: "reverter_parcial", entidadeRef: batchId });
  }

  return { batchId, relatorio, idempotente: false };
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
export async function revogarAoConfirmar(
  deps: ReverterDeps,
  contaId: string,
  idPedido: string,
): Promise<DesfechoReverter | null> {
  // Localiza o lote que contém um item pendente p/ este pedido.
  const lotes = await withConta(
    contaId,
    (tx) =>
      tx.loteReverter.findMany({
        where: { contaId },
        select: { id: true, batchId: true, relatorio: true },
      }),
    deps.db,
  );

  for (const lote of lotes) {
    const rel = lote.relatorio as unknown as ItemRelatorio[];
    const idx = rel.findIndex(
      (i) => i.idPedido === idPedido && i.desfecho === "revogacao_pendente",
    );
    if (idx < 0) continue;

    const item = rel[idx]!;
    const desf = await revogarAgora(deps, {
      idPedido,
      chipId: item.chipId ?? "",
      messageId: item.messageId ?? "",
      grupoId: item.grupoId ?? "",
      sendChamado: true,
      ackRecebido: true,
      estado: "entregue",
      subEstado: null,
    });

    // Reescreve o item resolvido no relatório (idempotência: não-pendente = stop).
    rel[idx] = { idPedido, desfecho: desf };
    await withConta(
      contaId,
      (tx) =>
        tx.loteReverter.update({
          where: { id: lote.id },
          data: { relatorio: rel as unknown as object },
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
async function revogarAgora(
  deps: ReverterDeps,
  d: {
    idPedido: string;
    chipId: string;
    messageId: string;
    grupoId: string;
    sendChamado: boolean;
    ackRecebido: boolean;
    estado: string;
    subEstado: string | null;
  },
): Promise<DesfechoReverter> {
  const transporte = deps.transportePorChip(d.chipId);
  if (!transporte) return "nao_acionavel"; // só o número que enviou revoga; deslogado.

  const jid = await deps.jidDoGrupo(d.grupoId);
  if (!jid) return "nao_acionavel";

  try {
    await transporte.revoke(jid as Jid, d.messageId as MessageId);
    return "revogado";
  } catch {
    // best-effort: fora da janela / WhatsApp recusou.
    return "fora_da_janela";
  }
}
