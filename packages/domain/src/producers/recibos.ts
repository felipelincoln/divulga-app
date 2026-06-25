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

import { withConta } from "@divulga/db";
import type { PrismaClient } from "@divulga/db";
import type { ReceiptsEvento } from "@divulga/contracts";

export interface RecibosDeps {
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
export async function persistirRecibos(
  deps: RecibosDeps,
  contaId: string,
  recibos: ReceiptsEvento,
): Promise<void> {
  if (recibos.length === 0) return;
  const agora = (deps.now ?? (() => new Date()))();
  await withConta(
    contaId,
    async (tx) => {
      for (const r of recibos) {
        if (!r.user_jid) continue; // sem identidade → não persiste (evita balde "")
        const userHash = deps.hashUser(r.user_jid);
        await tx.$executeRaw`
          INSERT INTO recibo_leitura
            (id, conta_id, message_id, user_hash, delivered_at, read_at, cobertura, criado_em)
          VALUES
            (gen_random_uuid(), ${contaId}, ${r.message_id}, ${userHash},
             ${r.delivered_at ?? null}, ${r.read_at ?? null}, 'normal'::"ReciboCobertura", ${agora})
          ON CONFLICT (conta_id, message_id, user_hash) DO UPDATE SET
            delivered_at = COALESCE(EXCLUDED.delivered_at, recibo_leitura.delivered_at),
            read_at      = COALESCE(EXCLUDED.read_at,      recibo_leitura.read_at)
        `;
      }
    },
    deps.db,
  );
}
