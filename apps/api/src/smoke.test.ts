// @divulga/api — SMOKE TEST.
//
// Sobe o app EM MEMÓRIA (createServer, sem .listen) e exercita o caminho
// completo borda→router→context→withConta com um PrismaClient FAKE (sem
// Postgres real): 1 query (campanhas.list) + 1 mutation simples (chips.create).
// Valida que o appRouter está montado, o ctx é injetado (conta implícita), o
// withConta encadeia a tx e o zod valida os inputs.

import { describe, expect, it, vi } from "vitest";

import { createServer } from "./server.js";
import { appRouter } from "./app.js";
import { criarContextDireto } from "./context.js";
import { createCallerFactory } from "./trpc.js";

// ── Fake PrismaClient mínimo ─────────────────────────────────────────────────
// `withConta` faz client.$transaction(fn) e chama fn(tx) com SET LOCAL via
// tx.$executeRaw. O fake roda fn(tx) direto e expõe só os métodos usados pelos
// 2 procedures testados.

function criarPrismaFake() {
  const campanhaCriada = {
    id: "00000000-0000-0000-0000-0000000000aa",
    nome: "Promo Teste",
  };
  const chipCriado = {
    id: "00000000-0000-0000-0000-0000000000bb",
    label: "Chip 1",
  };

  // Cupom com shopIdRestricao BigInt — o JSON.stringify nativo do adapter
  // Fastify-tRPC LANÇA em BigInt sem o toJSON global (server.ts).
  const cupomComShopId = {
    id: "00000000-0000-0000-0000-0000000000cc",
    codigo: "PROMO10",
    shopIdRestricao: 1234567890123456789n,
  };

  const tx = {
    $executeRaw: vi.fn(async () => 1),
    campanha: {
      findMany: vi.fn(async () => [campanhaCriada]),
    },
    chip: {
      create: vi.fn(async () => chipCriado),
    },
    cupom: {
      findMany: vi.fn(async () => [cupomComShopId]),
    },
  };

  const db = {
    $transaction: vi.fn(async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx)),
  };

  return { db, tx, campanhaCriada, chipCriado, cupomComShopId };
}

describe("apps/api smoke", () => {
  it("monta o servidor em memória sem subir a porta", async () => {
    const { db } = criarPrismaFake();
    const app = await createServer({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      deps: { db: db as any },
      logger: false,
    });
    expect(app).toBeTruthy();
    // /health responde sem tocar rede externa.
    const res = await app.inject({ method: "GET", url: "/health" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });
    await app.close();
  });

  it("QUERY campanhas.list → usa ctx.contaId + withConta + db fake", async () => {
    const { db, tx } = criarPrismaFake();
    const createCaller = createCallerFactory(appRouter);
    const caller = createCaller(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      criarContextDireto({ deps: { db: db as any } }),
    );

    const out = await caller.campanhas.list({});
    expect(out.items).toHaveLength(1);
    expect(out.items[0]!.nome).toBe("Promo Teste");
    // confirmou que passou pela transação (withConta).
    expect(db.$transaction).toHaveBeenCalledOnce();
    expect(tx.campanha.findMany).toHaveBeenCalledOnce();
  });

  it("MUTATION chips.create → valida input (zod) e grava via db fake", async () => {
    const { db, tx } = criarPrismaFake();
    const createCaller = createCallerFactory(appRouter);
    const caller = createCaller(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      criarContextDireto({ deps: { db: db as any } }),
    );

    const chip = await caller.chips.create({ label: "Chip 1", limiteDiario: 150 });
    expect(chip.label).toBe("Chip 1");
    expect(tx.chip.create).toHaveBeenCalledOnce();

    // input inválido (label vazio) → zod barra antes de tocar o db.
    await expect(caller.chips.create({ label: "" })).rejects.toThrow();
  });

  it("HTTP /trpc biblioteca.cupons.list serializa shopIdRestricao BigInt como string (não 500)", async () => {
    const { db } = criarPrismaFake();
    const app = await createServer({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      deps: { db: db as any },
      logger: false,
    });
    // Caminho REAL: adapter Fastify-tRPC → JSON.stringify nativo (sem transformer).
    const res = await app.inject({
      method: "GET",
      url: "/trpc/biblioteca.cupons.list?input=" + encodeURIComponent(JSON.stringify({})),
    });
    expect(res.statusCode).toBe(200); // antes do fix: 500 (BigInt não serializa).
    const item = res.json().result.data.items[0];
    expect(item.shopIdRestricao).toBe("1234567890123456789");
    await app.close();
  });
});
