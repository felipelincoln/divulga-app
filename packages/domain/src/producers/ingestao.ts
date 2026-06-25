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

import { withAccount } from "@divulga/db";

import { processLink } from "./pipeline.js";
import {
  openLinkStatus,
  seedLinkStatusCount,
  type FinalReaction,
} from "./link-status.js";
import type {
  CampaignSnapshot,
  InboundMsg,
  PipelineDeps,
} from "./tipos.js";

/** Regex de URL Shopee BR (longo, slug, afiliado e encurtado s.shopee). */
const SHOPEE_URL_RE =
  /https?:\/\/(?:[a-z0-9-]+\.)*shopee\.com\.br\/[^\s]+|https?:\/\/s\.shopee\.com\.br\/[^\s]+/i;

/** Extrai o 1º link Shopee do texto, ou `null`. */
export function extractShopeeLink(text: string): string | null {
  const m = text.match(SHOPEE_URL_RE);
  return m ? m[0] : null;
}

export interface IngestionDeps extends PipelineDeps {
  /** resolve a campanha que escuta um grupo de entrada → snapshot completo. */
  loadCampaignByEntryGroup: (
    accountId: string,
    entryGroupJid: string,
  ) => Promise<CampaignSnapshot | null>;
  /** aplica o react no WhatsApp (best-effort, pós-commit). Opcional. */
  applyReact?: (msg: InboundMsg, reaction: "ampulheta" | FinalReaction) => Promise<void>;
  /** confere o echo-guard durável por messageId. Opcional (default: sem guard). */
  isEcho?: (chipId: string, messageId: string) => Promise<boolean>;
}

export interface IngestionResult {
  /** por que o handler terminou. */
  outcome:
    | "ignorado_eco"
    | "ignorado_sem_link"
    | "ignorado_duplicado"
    | "ignorado_sem_campanha"
    | "processado";
  reaction?: FinalReaction | null;
}

/** §5 — handler de uma mensagem inbound do grupo de entrada. */
export async function onInbound(
  deps: IngestionDeps,
  m: InboundMsg,
): Promise<IngestionResult> {
  const now = (deps.now ?? (() => new Date()))();

  // 1. Echo-guard.
  if (deps.isEcho && (await deps.isEcho(m.chipId, m.messageId))) {
    return { outcome: "ignorado_eco" };
  }

  // 2. Extrai o link.
  const rawLink = extractShopeeLink(m.text);
  if (!rawLink) {
    return { outcome: "ignorado_sem_link" };
  }

  // 3. DEDUP DURÁVEL cross-chip — exatamente 1 chip vence.
  const won = await withAccount(
    m.accountId,
    (tx) => tx.$executeRaw`
      INSERT INTO ingestao_dedup
        (conta_id, grupo_entrada_jid, message_id, vencedor_key, entregue_campanha, criado_em)
      VALUES (${m.accountId}, ${m.entryGroupJid}, ${m.messageId},
              ${JSON.stringify(m.key)}::jsonb, false, ${now})
      ON CONFLICT (conta_id, grupo_entrada_jid, message_id) DO NOTHING
    `,
    deps.db,
  );
  if (won === 0) {
    return { outcome: "ignorado_duplicado" };
  }

  // 4. Resolve a campanha-alvo.
  const campaign = await deps.loadCampaignByEntryGroup(m.accountId, m.entryGroupJid);
  if (!campaign) {
    return { outcome: "ignorado_sem_campanha" };
  }

  // 5. Abre o link status + react ⌛.
  const linkStatusId = await openLinkStatus(deps, {
    accountId: m.accountId,
    campaignId: campaign.campaignId,
    messageId: m.messageId,
    key: m.key,
    rawLink,
  });
  await deps.applyReact?.(m, "ampulheta");

  // 6. Pipeline (§1).
  const result = await processLink(deps, {
    accountId: m.accountId,
    campaign,
    rawLink,
    linkStatusId,
  });

  // 7. SEMEIA a contagem esperada → status nasce `em_andamento`/⌛. O fechamento
  //    real (✅/⚠️/❌) vem por agregação dos terminais de envio
  //    (contabilizarTerminalCampanha no handler de runtime). BORDA: se nada
  //    disparou (0 grupos), fecha já aqui (❌/⚠️) e devolve a reação p/ o react.
  const reaction = await seedLinkStatusCount(
    deps,
    linkStatusId,
    m.accountId,
    result,
    result.cycle ?? null,
  );
  if (reaction) await deps.applyReact?.(m, reaction);

  // 8. Marca o handoff concluído (telemetria do vencedor).
  await withAccount(
    m.accountId,
    (tx) =>
      tx.ingestionDedup.update({
        where: {
          contaId_grupoEntradaJid_messageId: {
            accountId: m.accountId,
            entryGroupJid: m.entryGroupJid,
            messageId: m.messageId,
          },
        },
        data: { deliveredCampaign: true },
      }),
    deps.db,
  );

  return { outcome: "processado", reaction };
}
