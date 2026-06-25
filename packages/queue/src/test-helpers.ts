// Helpers de teste — fixtures (conta/grupo/chip) + factory de Pedido + limpeza.
// Rodam contra o Postgres real do docker (DATABASE_URL do env). O orquestrador
// sobe o docker e roda os testes; aqui só escrevemos/limpamos linhas.

import { randomUUID } from "node:crypto";

import { DEFAULT_ACCOUNT, prisma, withAccount } from "@divulga/db";
import type { Job, BlastPolicy } from "@divulga/contracts";

import type { AccountId, GroupId } from "./types.js";

export const ACCOUNT = DEFAULT_ACCOUNT as unknown as AccountId;

/** Garante que a conta padrão existe (o seed normalmente já criou). */
export async function ensureAccount(): Promise<void> {
  await prisma.account.upsert({
    where: { id: DEFAULT_ACCOUNT },
    update: {},
    create: { id: DEFAULT_ACCOUNT, name: "Conta de teste" },
  });
}

/** Cria um grupo (raia) novo e retorna seu id. */
export async function createGroup(subject = "raia-teste"): Promise<GroupId> {
  const id = randomUUID();
  await withAccount(DEFAULT_ACCOUNT, (tx) =>
    tx.group.create({
      data: {
        id,
        accountId: DEFAULT_ACCOUNT,
        jid: `${id}@g.us`,
        subject,
      },
    }),
  );
  return id as GroupId;
}

/** Cria um chip (consumidor) novo e retorna seu id. */
export async function createChip(label = "chip-teste"): Promise<string> {
  const id = randomUUID();
  await withAccount(DEFAULT_ACCOUNT, (tx) =>
    tx.chip.create({ data: { id, accountId: DEFAULT_ACCOUNT, label } }),
  );
  return id;
}

/** Monta um envelope de Pedido mínimo (origem disparo_rapido = passagem-livre). */
export function newJob(
  group: GroupId,
  over: Partial<{
    job_id: string;
    batch_id: string;
    rate_key: string;
    blast_policy: BlastPolicy;
    text: string;
  }> = {},
): Job {
  const idp = over.job_id ?? randomUUID();
  const batch = over.batch_id ?? randomUUID();
  return {
    job_id: idp as Job["id_pedido"],
    account_id: ACCOUNT,
    group_id: group,
    source: { type: "disparo_rapido", blast_id: batch as never },
    batch_id: batch as Job["batch_id"],
    rate_key: (over.rate_key ?? `rk-${idp}`) as Job["rate_key"],
    post: { type: "card", text: over.text ?? "oi" },
    ...(over.blast_policy ? { blast_policy: over.blast_policy } : {}),
  };
}

/** Apaga pedidos/tombstones/leases da conta — isolamento entre testes. */
export async function cleanup(): Promise<void> {
  await withAccount(DEFAULT_ACCOUNT, async (tx) => {
    await tx.dispatch.deleteMany({});
    await tx.outbox.deleteMany({});
    await tx.jobTombstone.deleteMany({});
    await tx.job.deleteMany({});
    await tx.laneLease.deleteMany({});
  });
  // chips/grupos: removidos por suite (FKs); cada teste cria os seus.
  await withAccount(DEFAULT_ACCOUNT, async (tx) => {
    await tx.chipGroup.deleteMany({});
    await tx.group.deleteMany({});
    await tx.chip.deleteMany({});
  });
}
