// Store Postgres do echo-guard — grava em `chip_outbound_durable` sob RLS.
//
// Vive à parte de `echo-guard.ts` porque importa @divulga/db (Prisma + withConta);
// assim o núcleo do echo-guard e o FakeTransport ficam testáveis sem banco. Só os
// runners de produção que querem durabilidade real importam este módulo.
//
// `marcar` é idempotente via upsert no PK composto [chip_id, message_id] —
// reenvio com o mesmo messageId determinístico é no-op.

import { withConta, type PrismaClient } from "@divulga/db";
import type { ChipId, MessageId } from "@divulga/contracts";

import type { OutboundStore } from "./echo-guard.js";

export interface PrismaOutboundStoreDeps {
  db: PrismaClient;
  contaId: string;
}

export function prismaEchoStore(deps: PrismaOutboundStoreDeps): OutboundStore {
  const { db, contaId } = deps;
  return {
    async marcar(chipId: ChipId, messageId: MessageId): Promise<void> {
      await withConta(
        contaId,
        (tx) =>
          tx.chipOutboundDurable.upsert({
            where: { chipId_messageId: { chipId, messageId } },
            // Já existe (reenvio com mesmo id determinístico) → no-op.
            update: {},
            create: { chipId, contaId, messageId },
          }),
        db,
      );
    },
    async existe(chipId: ChipId, messageId: MessageId): Promise<boolean> {
      const found = await withConta(
        contaId,
        (tx) =>
          tx.chipOutboundDurable.findUnique({
            where: { chipId_messageId: { chipId, messageId } },
            select: { messageId: true },
          }),
        db,
      );
      return found !== null;
    },
  };
}
