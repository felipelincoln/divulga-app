// @divulga/api — router CHIPS / NÚMEROS (EXEMPLAR).
//
// 03-api-contratos §3. CRUD do slot de chip + ciclo de vida (enable/disable) +
// conexão por QR (connect/logout) + health agregado. A criação NÃO sobe socket
// (só cria o slot); o QR vem depois via connect → stream /stream/chips/:id/session.
//
// connect/logout dependem do TRANSPORTE vivo (criarTransporte + authStore +
// leaseGuard) que é runtime da orquestração: marcados // WIRE-RUNTIME. O resto
// (CRUD/enable/disable/health) é Prisma direto sob withConta.

import { z } from "zod";
import { TRPCError } from "@trpc/server";

import { withConta } from "@divulga/db";

import { router, publicProcedure } from "../trpc.js";

// ── Schemas ──────────────────────────────────────────────────────────────────

const jitterInput = z
  .object({
    minMs: z.number().int().min(0),
    maxMs: z.number().int().min(0),
  })
  .refine((j: { minMs: number; maxMs: number }) => j.maxMs >= j.minMs, {
    message: "jitter.maxMs deve ser >= minMs",
  });

const criarChipInput = z.object({
  label: z.string().min(1),
  limiteDiario: z.number().int().positive().optional(),
  jitter: jitterInput.optional(),
  aquecimentoLigado: z.boolean().optional(),
});

const editarChipInput = z.object({
  id: z.string().uuid(),
  label: z.string().min(1).optional(),
  limiteDiario: z.number().int().positive().optional(),
  jitter: jitterInput.optional(),
  aquecimentoLigado: z.boolean().optional(),
});

// ─────────────────────────────────────────────────────────────────────────────
// Router
// ─────────────────────────────────────────────────────────────────────────────

export const chipsRouter = router({
  // ── LISTA ──────────────────────────────────────────────────────────────────
  list: publicProcedure.query(async ({ ctx }) => {
    const rows = await withConta(
      ctx.contaId,
      (tx) =>
        tx.chip.findMany({
          where: { contaId: ctx.contaId, estado: { not: "arquivado" } },
          orderBy: { criadoEm: "desc" },
        }),
      ctx.db,
    );
    return { items: rows };
  }),

  // ── DETALHE ──────────────────────────────────────────────────────────────────
  get: publicProcedure
    .input(z.object({ id: z.string().uuid() }))
    .query(async ({ ctx, input }) => {
      const c = await withConta(
        ctx.contaId,
        (tx) => tx.chip.findUnique({ where: { id: input.id } }),
        ctx.db,
      );
      if (!c) throw new TRPCError({ code: "NOT_FOUND", message: "chip não encontrado" });
      return c;
    }),

  // ── CRIA SLOT (sem QR ainda) ─────────────────────────────────────────────────
  create: publicProcedure.input(criarChipInput).mutation(async ({ ctx, input }) => {
    return withConta(
      ctx.contaId,
      (tx) =>
        tx.chip.create({
          data: {
            contaId: ctx.contaId,
            label: input.label,
            ...(input.limiteDiario !== undefined && {
              limiteDiario: input.limiteDiario,
              limiteEfetivoHoje: input.limiteDiario,
            }),
            ...(input.jitter && {
              jitterMinMs: input.jitter.minMs,
              jitterMaxMs: input.jitter.maxMs,
            }),
            ...(input.aquecimentoLigado !== undefined && {
              aquecimentoLigado: input.aquecimentoLigado,
              estadoRampa: input.aquecimentoLigado ? "aquecendo" : "aquecido",
            }),
          },
        }),
      ctx.db,
    );
  }),

  // ── EDITA CONFIG ─────────────────────────────────────────────────────────────
  update: publicProcedure.input(editarChipInput).mutation(async ({ ctx, input }) => {
    return withConta(
      ctx.contaId,
      (tx) =>
        tx.chip.update({
          where: { id: input.id },
          data: {
            ...(input.label !== undefined && { label: input.label }),
            ...(input.limiteDiario !== undefined && { limiteDiario: input.limiteDiario }),
            ...(input.jitter && {
              jitterMinMs: input.jitter.minMs,
              jitterMaxMs: input.jitter.maxMs,
            }),
            // desligar aquecimento marca o chip como aquecido (orquestracao-chips).
            ...(input.aquecimentoLigado !== undefined && {
              aquecimentoLigado: input.aquecimentoLigado,
              ...(input.aquecimentoLigado ? {} : { estadoRampa: "aquecido" as const }),
            }),
          },
        }),
      ctx.db,
    );
  }),

  // ── ENABLE / DISABLE (ciclo de vida) ────────────────────────────────────────
  enable: publicProcedure
    .input(z.object({ id: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      return withConta(
        ctx.contaId,
        (tx) =>
          tx.chip.update({
            where: { id: input.id },
            data: { estado: "ativo", desabilitadoEm: null },
          }),
        ctx.db,
      );
    }),

  disable: publicProcedure
    .input(z.object({ id: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      return withConta(
        ctx.contaId,
        (tx) =>
          tx.chip.update({
            where: { id: input.id },
            data: { estado: "desabilitado", desabilitadoEm: new Date() },
          }),
        ctx.db,
      );
    }),

  // ── DELETE (descarta cred cifrada) = arquivar ───────────────────────────────
  remove: publicProcedure
    .input(z.object({ id: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      return withConta(
        ctx.contaId,
        async (tx) => {
          // descarta a credencial cifrada (chip_auth) e arquiva o slot.
          await tx.chipAuth.deleteMany({ where: { chipId: input.id } });
          return tx.chip.update({
            where: { id: input.id },
            data: { estado: "arquivado", arquivadoEm: new Date(), estadoSessao: "deslogado" },
          });
        },
        ctx.db,
      );
    }),

  // ── CONNECT (inicia pareamento; QR sai pelo stream) ─────────────────────────
  // WIRE-RUNTIME: sobe o socket via criarTransporte({kind, authStore, leaseGuard,
  // chip_id, echoGuard}) e liga onQr/onOpen/onLoggedOut → sseBus.publicar(
  // Topicos.chipSession(id), ...). A camada de transporte/sessão da orquestração
  // dona do socket faz a fiação; aqui só marcamos o slot como pareando.
  connect: publicProcedure
    .input(z.object({ id: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      return withConta(
        ctx.contaId,
        async (tx) => {
          // Idempotente: NÃO reinicia uma sessão já aberta. O connect só SINALIZA
          // o supervisor a parear um chip desconectado; clobberar qr_pendente sobre
          // um socket vivo apenas desincroniza o DB (o socket não reinicia).
          const atual = await tx.chip.findUniqueOrThrow({
            where: { id: input.id },
            select: { estadoSessao: true },
          });
          if (atual.estadoSessao === "aberto") {
            return { iniciado: false, jaConectado: true, chipId: input.id };
          }
          await tx.chip.update({
            where: { id: input.id },
            data: { estadoSessao: "qr_pendente" },
          });
          // WIRE-RUNTIME: o supervisor sobe o socket e dispara onQr no pareamento.
          return { iniciado: true, jaConectado: false, chipId: input.id };
        },
        ctx.db,
      );
    }),

  // ── LOGOUT (descarta cred) ───────────────────────────────────────────────────
  logout: publicProcedure
    .input(z.object({ id: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      await withConta(
        ctx.contaId,
        async (tx) => {
          await tx.chipAuth.deleteMany({ where: { chipId: input.id } });
          await tx.chip.update({
            where: { id: input.id },
            data: { estadoSessao: "deslogado", telefone: null },
          });
        },
        ctx.db,
      );
      // WIRE-RUNTIME: transporte.logout() — fecha socket e descarta cred viva.
      return { deslogado: true, chipId: input.id };
    }),

  // ── HEALTH (console do operador) ────────────────────────────────────────────
  // por_chip (saldo/limite/aquecimento/sessão) + fila + cota_conta. Saldo e
  // profundidade de fila vêm da orquestração: parte é WIRE-RUNTIME (idade head-of-
  // line); o que está em tabela já é lido.
  health: publicProcedure.query(async ({ ctx }) => {
    const hoje = new Date();
    return withConta(
      ctx.contaId,
      async (tx) => {
        const chips = await tx.chip.findMany({
          where: { contaId: ctx.contaId, estado: { not: "arquivado" } },
          include: {
            saldosDiarios: {
              where: { dia: new Date(hoje.toISOString().slice(0, 10)) },
              take: 1,
            },
          },
        });
        const conta = await tx.conta.findUnique({ where: { id: ctx.contaId } });
        const profundidade = await tx.pedido.count({
          where: { contaId: ctx.contaId, estado: "pendente" },
        });

        const porChip = chips.map((c) => {
          const saldo = c.saldosDiarios[0];
          const limiteEfetivo = saldo?.limiteEfetivo ?? c.limiteEfetivoHoje;
          const consumido = saldo?.consumido ?? 0;
          return {
            id: c.id,
            label: c.label,
            saldo: Math.max(limiteEfetivo - consumido, 0),
            limiteEfetivo,
            estadoAquecimento: c.estadoRampa,
            statusSessao: c.estadoSessao,
            // WIRE-RUNTIME: contador de reconexões (métrica de runtime do socket).
            reconexoes: 0,
          };
        });

        return {
          porChip,
          fila: {
            profundidade,
            // WIRE-RUNTIME: idade head-of-line (vem do reaper/orquestração).
            idadeHeadOfLineSeg: null as number | null,
          },
          cotaConta: {
            usado: porChip.reduce((s, c) => s + (c.limiteEfetivo - c.saldo), 0),
            teto: conta?.tetoConta ?? null,
          },
        };
      },
      ctx.db,
    );
  }),
});
