// Postgres store for the echo-guard — writes to `chip_outbound_durable` under RLS.
//
// Lives apart from `echo-guard.ts` because it imports @divulga/db (Prisma +
// withAccount); this keeps the echo-guard core testable without a database
// (in-memory store). Only the production runners that want real durability import
// this module.
//
// `mark` is idempotent via upsert on the composite PK [chip_id, message_id] — a
// resend with the same deterministic messageId is a no-op.

import { withAccount, type PrismaClient } from "@divulga/db";
import type { ChipId, MessageId } from "@divulga/contracts";

import type { OutboundStore } from "./echo-guard.js";

export interface PrismaOutboundStoreDeps {
  db: PrismaClient;
  accountId: string;
}

export function prismaEchoStore(deps: PrismaOutboundStoreDeps): OutboundStore {
  const { db, accountId } = deps;
  return {
    async mark(chipId: ChipId, messageId: MessageId): Promise<void> {
      await withAccount(
        accountId,
        (tx) =>
          tx.chipOutboundDurable.upsert({
            where: { chipId_messageId: { chipId, messageId } },
            // Already exists (resend with the same deterministic id) → no-op.
            update: {},
            create: { chipId, accountId, messageId },
          }),
        db,
      );
    },
    async exists(chipId: ChipId, messageId: MessageId): Promise<boolean> {
      const found = await withAccount(
        accountId,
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
