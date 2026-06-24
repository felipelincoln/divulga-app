// Helpers de teste — fixtures (conta/grupo/chip) + factory de Pedido + limpeza.
// Rodam contra o Postgres real do docker (DATABASE_URL do env). O orquestrador
// sobe o docker e roda os testes; aqui só escrevemos/limpamos linhas.

import { randomUUID } from "node:crypto";

import { CONTA_PADRAO, prisma, withConta } from "@divulga/db";
import type { Pedido, PoliticaDisparo } from "@divulga/contracts";

import type { ContaId, GrupoId } from "./types.js";

export const CONTA = CONTA_PADRAO as unknown as ContaId;

/** Garante que a conta padrão existe (o seed normalmente já criou). */
export async function garantirConta(): Promise<void> {
  await prisma.conta.upsert({
    where: { id: CONTA_PADRAO },
    update: {},
    create: { id: CONTA_PADRAO, nome: "Conta de teste" },
  });
}

/** Cria um grupo (raia) novo e retorna seu id. */
export async function criarGrupo(subject = "raia-teste"): Promise<GrupoId> {
  const id = randomUUID();
  await withConta(CONTA_PADRAO, (tx) =>
    tx.grupo.create({
      data: {
        id,
        contaId: CONTA_PADRAO,
        jid: `${id}@g.us`,
        subject,
      },
    }),
  );
  return id as GrupoId;
}

/** Cria um chip (consumidor) novo e retorna seu id. */
export async function criarChip(label = "chip-teste"): Promise<string> {
  const id = randomUUID();
  await withConta(CONTA_PADRAO, (tx) =>
    tx.chip.create({ data: { id, contaId: CONTA_PADRAO, label } }),
  );
  return id;
}

/** Monta um envelope de Pedido mínimo (origem disparo_rapido = passagem-livre). */
export function novoPedido(
  grupo: GrupoId,
  over: Partial<{
    id_pedido: string;
    batch_id: string;
    rate_key: string;
    politica_disparo: PoliticaDisparo;
    texto: string;
  }> = {},
): Pedido {
  const idp = over.id_pedido ?? randomUUID();
  const batch = over.batch_id ?? randomUUID();
  return {
    id_pedido: idp as Pedido["id_pedido"],
    conta_id: CONTA,
    grupo_id: grupo,
    origem: { tipo: "disparo_rapido", disparo_id: batch as never },
    batch_id: batch as Pedido["batch_id"],
    rate_key: (over.rate_key ?? `rk-${idp}`) as Pedido["rate_key"],
    post: { tipo: "card", texto: over.texto ?? "oi" },
    ...(over.politica_disparo ? { politica_disparo: over.politica_disparo } : {}),
  };
}

/** Apaga pedidos/tombstones/leases da conta — isolamento entre testes. */
export async function limpar(): Promise<void> {
  await withConta(CONTA_PADRAO, async (tx) => {
    await tx.despacho.deleteMany({});
    await tx.outbox.deleteMany({});
    await tx.pedidoTombstone.deleteMany({});
    await tx.pedido.deleteMany({});
    await tx.leaseRaia.deleteMany({});
  });
  // chips/grupos: removidos por suite (FKs); cada teste cria os seus.
  await withConta(CONTA_PADRAO, async (tx) => {
    await tx.chipGrupo.deleteMany({});
    await tx.grupo.deleteMany({});
    await tx.chip.deleteMany({});
  });
}
