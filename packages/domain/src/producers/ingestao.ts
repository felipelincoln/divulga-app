// PRODUCERS §5 — INGESTÃO (handler `onInbound` do grupo de entrada).
//
// Borda do transporte. Dois chips no MESMO grupo de entrada não podem processar
// a mesma mensagem 2×. Ordem:
//
//   1. Echo-guard: msg fromMe que bate em chip_outbound_durable → ignora.
//   2. Extrai o link Shopee do texto. Sem link → ignora silenciosamente.
//   3. DEDUP DURÁVEL cross-chip — ingestao_dedup por
//      (conta × grupo_entrada × messageId), ON CONFLICT DO NOTHING → 1 vencedor.
//   4. Resolve a campanha-alvo pelo grupoEntradaJid (carrega o snapshot).
//   5. Abre o link status + react ⌛.
//   6. Dispara o pipeline (§1).
//   7. Fecha o status/reação (§2) → ✅/⚠️/❌.
//   8. Marca ingestao_dedup.entregue_campanha = true.
//
// A COLAGEM pula 1–4: a UI chama direto `processarLink` (e opcionalmente abre um
// link status sem messageId/react). O pipeline (§1) é o mesmo nas duas fontes.

import { withConta } from "@divulga/db";

import { processarLink } from "./pipeline.js";
import {
  abrirLinkStatus,
  semearContagemLinkStatus,
  type ReacaoFinal,
} from "./link-status.js";
import type {
  CampanhaSnapshot,
  InboundMsg,
  PipelineDeps,
} from "./tipos.js";

/** Regex de URL Shopee BR (longo, slug, afiliado e encurtado s.shopee). */
const URL_SHOPEE_RE =
  /https?:\/\/(?:[a-z0-9-]+\.)*shopee\.com\.br\/[^\s]+|https?:\/\/s\.shopee\.com\.br\/[^\s]+/i;

/** Extrai o 1º link Shopee do texto, ou `null`. */
export function extrairLinkShopee(texto: string): string | null {
  const m = texto.match(URL_SHOPEE_RE);
  return m ? m[0] : null;
}

export interface IngestaoDeps extends PipelineDeps {
  /** resolve a campanha que escuta um grupo de entrada → snapshot completo. */
  carregarCampanhaPorGrupoEntrada: (
    contaId: string,
    grupoEntradaJid: string,
  ) => Promise<CampanhaSnapshot | null>;
  /** aplica o react no WhatsApp (best-effort, pós-commit). Opcional. */
  aplicarReact?: (msg: InboundMsg, reacao: "ampulheta" | ReacaoFinal) => Promise<void>;
  /** confere o echo-guard durável por messageId. Opcional (default: sem guard). */
  ehEco?: (chipId: string, messageId: string) => Promise<boolean>;
}

export interface IngestaoResultado {
  /** por que o handler terminou. */
  desfecho:
    | "ignorado_eco"
    | "ignorado_sem_link"
    | "ignorado_duplicado"
    | "ignorado_sem_campanha"
    | "processado";
  reacao?: ReacaoFinal | null;
}

/** §5 — handler de uma mensagem inbound do grupo de entrada. */
export async function onInbound(
  deps: IngestaoDeps,
  m: InboundMsg,
): Promise<IngestaoResultado> {
  const agora = (deps.now ?? (() => new Date()))();

  // 1. Echo-guard.
  if (deps.ehEco && (await deps.ehEco(m.chipId, m.messageId))) {
    return { desfecho: "ignorado_eco" };
  }

  // 2. Extrai o link.
  const linkCru = extrairLinkShopee(m.texto);
  if (!linkCru) {
    return { desfecho: "ignorado_sem_link" };
  }

  // 3. DEDUP DURÁVEL cross-chip — exatamente 1 chip vence.
  const venceu = await withConta(
    m.contaId,
    (tx) => tx.$executeRaw`
      INSERT INTO ingestao_dedup
        (conta_id, grupo_entrada_jid, message_id, vencedor_key, entregue_campanha, criado_em)
      VALUES (${m.contaId}, ${m.grupoEntradaJid}, ${m.messageId},
              ${JSON.stringify(m.key)}::jsonb, false, ${agora})
      ON CONFLICT (conta_id, grupo_entrada_jid, message_id) DO NOTHING
    `,
    deps.db,
  );
  if (venceu === 0) {
    return { desfecho: "ignorado_duplicado" };
  }

  // 4. Resolve a campanha-alvo.
  const campanha = await deps.carregarCampanhaPorGrupoEntrada(m.contaId, m.grupoEntradaJid);
  if (!campanha) {
    return { desfecho: "ignorado_sem_campanha" };
  }

  // 5. Abre o link status + react ⌛.
  const linkStatusId = await abrirLinkStatus(deps, {
    contaId: m.contaId,
    campanhaId: campanha.campanhaId,
    messageId: m.messageId,
    key: m.key,
    linkCru,
  });
  await deps.aplicarReact?.(m, "ampulheta");

  // 6. Pipeline (§1).
  const resultado = await processarLink(deps, {
    contaId: m.contaId,
    campanha,
    linkCru,
    linkStatusId,
  });

  // 7. SEMEIA a contagem esperada → status nasce `em_andamento`/⌛. O fechamento
  //    real (✅/⚠️/❌) vem por agregação dos terminais de envio
  //    (contabilizarTerminalCampanha no handler de runtime). BORDA: se nada
  //    disparou (0 grupos), fecha já aqui (❌/⚠️) e devolve a reação p/ o react.
  const reacao = await semearContagemLinkStatus(
    deps,
    linkStatusId,
    m.contaId,
    resultado,
    resultado.ciclo ?? null,
  );
  if (reacao) await deps.aplicarReact?.(m, reacao);

  // 8. Marca o handoff concluído (telemetria do vencedor).
  await withConta(
    m.contaId,
    (tx) =>
      tx.ingestaoDedup.update({
        where: {
          contaId_grupoEntradaJid_messageId: {
            contaId: m.contaId,
            grupoEntradaJid: m.grupoEntradaJid,
            messageId: m.messageId,
          },
        },
        data: { entregueCampanha: true },
      }),
    deps.db,
  );

  return { desfecho: "processado", reacao };
}
