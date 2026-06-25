// PRODUCERS — RECIBOS (onReceipts → recibo_leitura). integracao-zap.md §Receipts.
//
// Consumidor PURO/testável do hook `onReceipts` do transporte (fiado per-chip na
// borda, dentro de iniciarChip). Os recibos são CRUS: voláteis, parciais e só
// positivos; um participante pode disparar `delivered` e depois `read`. Persistimos
// um PISO de alcance (não censo) na tabela append-ish `recibo_leitura`.
//
// IDEMPOTÊNCIA: UPSERT por (conta × message_id × user_hash). COALESCE preserva o
// 1º timestamp não-nulo (delivered não some quando chega read depois). O user_jid
// (LID) é PSEUDONIMIZADO via `deps.hashUser` (HMAC com salt da conta) → guardamos
// só o `user_hash`, nunca o identificador cru (LGPD). Recibo SEM identidade
// (caminho agregado, user_jid="") é DESCARTADO — senão vira um balde "" fantasma.

import { withAccount } from "@divulga/db";
import type { PrismaClient } from "@divulga/db";
import type { ReceiptsEvent } from "@divulga/contracts";

export interface ReceiptsDeps {
  db: PrismaClient;
  now?: () => Date;
  /** Pseudonimiza o identificador do participante (HMAC com salt da conta). */
  hashUser: (lid: string) => string;
}

/**
 * Persiste um lote de recibos crus. Best-effort por design — a borda envolve em
 * try/catch p/ que um recibo nunca derrube o runner. Cada recibo vira um UPSERT
 * idempotente por participante (pseudonimizado).
 */
export async function persistReceipts(
  deps: ReceiptsDeps,
  accountId: string,
  receipts: ReceiptsEvent,
): Promise<void> {
  if (receipts.length === 0) return;
  const now = (deps.now ?? (() => new Date()))();
  await withAccount(
    accountId,
    async (tx) => {
      for (const r of receipts) {
        if (!r.user_jid) continue; // sem identidade → não persiste (evita balde "")
        const userHash = deps.hashUser(r.user_jid);
        await tx.$executeRaw`
          INSERT INTO recibo_leitura
            (id, conta_id, message_id, user_hash, delivered_at, read_at, cobertura, criado_em)
          VALUES
            (gen_random_uuid(), ${accountId}, ${r.message_id}, ${userHash},
             ${r.delivered_at ?? null}, ${r.read_at ?? null}, 'normal'::"ReciboCobertura", ${now})
          ON CONFLICT (conta_id, message_id, user_hash) DO UPDATE SET
            delivered_at = COALESCE(EXCLUDED.delivered_at, recibo_leitura.delivered_at),
            read_at      = COALESCE(EXCLUDED.read_at,      recibo_leitura.read_at)
        `;
      }
    },
    deps.db,
  );
}
