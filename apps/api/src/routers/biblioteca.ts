// @divulga/api — router BIBLIOTECA: cupons + templates + variáveis.
//
// 03-api-contratos §5 e §6. Sub-routers aninhados (cupons/templates/variaveis)
// p/ casar com os caminhos REST. Segue o PADRÃO de campanhas.ts/chips.ts:
//  - conta_id NUNCA vem do input — sai de ctx.contaId (single-workspace).
//  - toda query de domínio roda sob withConta (RLS por conta).
//  - listas paginadas → { items, nextCursor } (keyset por id desc).
//  - DELETE = arquivar (soft); NUNCA hard-delete (06-ciclo-vida).
//  - enable/disable = ciclo de vida (estado ativo/desabilitado + desabilitadoEm).
//
// CRUD simples = Prisma direto sob withConta. As AÇÕES de montagem (validar /
// preview / tags) usam funções JÁ PRONTAS do domínio: validarTemplate (parser),
// montarPost (render hermético com produto+cupom de exemplo).

import { z } from "zod";
import { TRPCError } from "@trpc/server";

import { withConta, Prisma } from "@divulga/db";
import {
  validarTemplate as validarTemplateDominio,
  montarPost,
  PREVIEW_DEFAULT,
  ProdutoInvalidoError,
  TemplateMalFormadoError,
} from "@divulga/domain";
import type {
  Cupom as CupomMontagem,
  PreviewConfig,
  ProdutoCanonico,
  VariavelLib,
} from "@divulga/domain";

import { router, publicProcedure } from "../trpc.js";

// ─────────────────────────────────────────────────────────────────────────────
// Schemas comuns
// ─────────────────────────────────────────────────────────────────────────────

const cursorInput = z.object({
  cursor: z.string().uuid().optional(),
  limite: z.number().int().min(1).max(200).optional(),
});

const statusInativoAtivo = z.enum(["ativo", "inativo"]);

// Tags do sistema (espelha montarPost.TAGS_SISTEMA / 03-api §6 /templates/tags).
const TAGS_SISTEMA = [
  "nome_produto",
  "preco",
  "preco_com_cupom",
  "cupom",
  "link_cupom",
  "link_produto",
] as const;

// ═════════════════════════════════════════════════════════════════════════════
// CUPONS (03-api §5) — CRUD + enable/disable. Percentual EXIGE teto_desconto.
// ═════════════════════════════════════════════════════════════════════════════

const cupomBase = z.object({
  codigo: z.string().min(1),
  tipo: z.enum(["fixo_reais", "percentual"]),
  valor: z.number().positive(),
  tetoDesconto: z.number().positive().nullish(),
  shopIdRestricao: z.union([z.string(), z.number()]).nullish(),
  minimoCompra: z.number().positive().nullish(),
  validadeInicio: z.string().datetime().nullish(),
  validadeFim: z.string().datetime().nullish(),
});

// Regra de domínio (montagem-do-post.md §Cupom): percentual sem teto é inválido.
const exigeTetoNoPercentual = (
  c: { tipo: string; tetoDesconto?: number | null },
  ctx: z.RefinementCtx,
) => {
  if (c.tipo === "percentual" && (c.tetoDesconto === undefined || c.tetoDesconto === null)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "cupom percentual exige teto_desconto",
      path: ["tetoDesconto"],
    });
  }
};

const criarCupomInput = cupomBase.superRefine(exigeTetoNoPercentual);

const editarCupomInput = cupomBase
  .partial()
  .extend({ id: z.string().uuid() })
  .superRefine((c, ctx) => {
    // só valida o par tipo/teto quando AMBOS chegam no patch (edição parcial).
    if (c.tipo !== undefined) exigeTetoNoPercentual(c as never, ctx);
  });

/** Converte BigInt-string/number opaco do front → BigInt do Prisma. */
function toBigIntOpt(v: string | number | null | undefined): bigint | null | undefined {
  if (v === undefined) return undefined;
  if (v === null) return null;
  return BigInt(v);
}

/** Converte número → Prisma.Decimal (ou null/undefined preservados). */
function toDecimalOpt(v: number | null | undefined): Prisma.Decimal | null | undefined {
  if (v === undefined) return undefined;
  if (v === null) return null;
  return new Prisma.Decimal(v);
}

/** Converte ISO-string → Date (ou null/undefined preservados). */
function toDateOpt(v: string | null | undefined): Date | null | undefined {
  if (v === undefined) return undefined;
  if (v === null) return null;
  return new Date(v);
}

const cuponsRouter = router({
  // ── LISTA ──────────────────────────────────────────────────────────────────
  list: publicProcedure
    .input(cursorInput.extend({ status: statusInativoAtivo.optional() }).optional())
    .query(async ({ ctx, input }) => {
      const limite = input?.limite ?? 50;
      const rows = await withConta(
        ctx.contaId,
        (tx) =>
          tx.cupom.findMany({
            where: {
              contaId: ctx.contaId,
              estado: { not: "arquivado" },
              ...(input?.status ? { status: input.status } : {}),
            },
            orderBy: [{ criadoEm: "desc" }, { id: "desc" }],
            take: limite + 1,
            ...(input?.cursor ? { cursor: { id: input.cursor }, skip: 1 } : {}),
          }),
        ctx.db,
      );
      const temMais = rows.length > limite;
      const items = temMais ? rows.slice(0, limite) : rows;
      return { items, nextCursor: temMais ? items[items.length - 1]!.id : undefined };
    }),

  // ── DETALHE ──────────────────────────────────────────────────────────────────
  get: publicProcedure
    .input(z.object({ id: z.string().uuid() }))
    .query(async ({ ctx, input }) => {
      const c = await withConta(
        ctx.contaId,
        (tx) => tx.cupom.findUnique({ where: { id: input.id } }),
        ctx.db,
      );
      if (!c) throw new TRPCError({ code: "NOT_FOUND", message: "cupom não encontrado" });
      return c;
    }),

  // ── CRIA ─────────────────────────────────────────────────────────────────────
  create: publicProcedure.input(criarCupomInput).mutation(async ({ ctx, input }) => {
    return withConta(
      ctx.contaId,
      (tx) =>
        tx.cupom.create({
          data: {
            contaId: ctx.contaId,
            codigo: input.codigo,
            tipo: input.tipo,
            valor: new Prisma.Decimal(input.valor),
            tetoDesconto: toDecimalOpt(input.tetoDesconto) ?? null,
            shopIdRestricao: toBigIntOpt(input.shopIdRestricao) ?? null,
            minimoCompra: toDecimalOpt(input.minimoCompra) ?? null,
            validadeInicio: toDateOpt(input.validadeInicio) ?? null,
            validadeFim: toDateOpt(input.validadeFim) ?? null,
          },
        }),
      ctx.db,
    );
  }),

  // ── EDITA ────────────────────────────────────────────────────────────────────
  update: publicProcedure.input(editarCupomInput).mutation(async ({ ctx, input }) => {
    const { id, ...rest } = input;
    return withConta(
      ctx.contaId,
      (tx) =>
        tx.cupom.update({
          where: { id },
          data: {
            ...(rest.codigo !== undefined && { codigo: rest.codigo }),
            ...(rest.tipo !== undefined && { tipo: rest.tipo }),
            ...(rest.valor !== undefined && { valor: new Prisma.Decimal(rest.valor) }),
            ...(rest.tetoDesconto !== undefined && { tetoDesconto: toDecimalOpt(rest.tetoDesconto) }),
            ...(rest.shopIdRestricao !== undefined && {
              shopIdRestricao: toBigIntOpt(rest.shopIdRestricao),
            }),
            ...(rest.minimoCompra !== undefined && { minimoCompra: toDecimalOpt(rest.minimoCompra) }),
            ...(rest.validadeInicio !== undefined && { validadeInicio: toDateOpt(rest.validadeInicio) }),
            ...(rest.validadeFim !== undefined && { validadeFim: toDateOpt(rest.validadeFim) }),
          },
        }),
      ctx.db,
    );
  }),

  // ── DELETE = ARQUIVAR (soft) ─────────────────────────────────────────────────
  remove: publicProcedure
    .input(z.object({ id: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      return withConta(
        ctx.contaId,
        (tx) =>
          tx.cupom.update({
            where: { id: input.id },
            data: { estado: "arquivado", arquivadoEm: new Date() },
          }),
        ctx.db,
      );
    }),

  // ── ENABLE / DISABLE (status manual ativo/inativo) ──────────────────────────
  enable: publicProcedure
    .input(z.object({ id: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      return withConta(
        ctx.contaId,
        (tx) =>
          tx.cupom.update({
            where: { id: input.id },
            data: { status: "ativo", estado: "ativo", desabilitadoEm: null },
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
          tx.cupom.update({
            where: { id: input.id },
            data: { status: "inativo", estado: "desabilitado", desabilitadoEm: new Date() },
          }),
        ctx.db,
      );
    }),
});

// ═════════════════════════════════════════════════════════════════════════════
// TEMPLATES (03-api §6) — CRUD + enable/disable + validar + preview + tags.
// ═════════════════════════════════════════════════════════════════════════════

const criarTemplateInput = z.object({
  nome: z.string().min(1),
  corpo: z.string(),
});

const editarTemplateInput = z.object({
  id: z.string().uuid(),
  nome: z.string().min(1).optional(),
  corpo: z.string().optional(),
});

// Produto/cupom de exemplo p/ a prévia (03-api §6 /templates/preview).
const produtoExemploInput = z
  .object({
    shopId: z.union([z.string(), z.number()]).optional(),
    itemId: z.union([z.string(), z.number()]).optional(),
    nome: z.string().nullish(),
    preco: z.number().nullish(),
    imagemSegura: z.string().nullish(),
    degradado: z.boolean().optional(),
  })
  .optional();

const cupomExemploInput = z
  .object({
    tipo: z.enum(["fixo_reais", "percentual"]),
    valor: z.number(),
    tetoDesconto: z.number().nullish(),
    codigo: z.string(),
    shopIdRestricao: z.union([z.string(), z.number()]).nullish(),
    minimoCompra: z.number().nullish(),
    validadeInicio: z.string().datetime().nullish(),
    validadeFim: z.string().datetime().nullish(),
    ativo: z.boolean().optional(),
  })
  .nullish();

const previewTemplateInput = z.object({
  corpo: z.string(),
  produtoExemplo: produtoExemploInput,
  cupomExemplo: cupomExemploInput,
  preview: z
    .object({
      titulo: z.boolean().optional(),
      descricao: z.boolean().optional(),
      imagem: z.enum(["original", "paisagem"]).optional(),
      corFundo: z
        .string()
        .regex(/^#[0-9a-fA-F]{6}$/)
        .optional(),
    })
    .optional(),
  modo: z.enum(["card", "midia"]).optional(),
});

// Produto-exemplo default (card "como vai ficar no WhatsApp" sem dados do user).
const PRODUTO_EXEMPLO_DEFAULT: ProdutoCanonico = {
  shopId: 123456,
  itemId: 987654,
  nome: "Fone Bluetooth XYZ",
  preco: 99.9,
  imagemSegura: "https://exemplo/imagem-produto.jpg",
  degradado: false,
};

const templatesRouter = router({
  // ── LISTA ──────────────────────────────────────────────────────────────────
  list: publicProcedure
    .input(cursorInput.optional())
    .query(async ({ ctx, input }) => {
      const limite = input?.limite ?? 50;
      const rows = await withConta(
        ctx.contaId,
        (tx) =>
          tx.template.findMany({
            where: { contaId: ctx.contaId, estado: { not: "arquivado" } },
            orderBy: [{ criadoEm: "desc" }, { id: "desc" }],
            take: limite + 1,
            ...(input?.cursor ? { cursor: { id: input.cursor }, skip: 1 } : {}),
          }),
        ctx.db,
      );
      const temMais = rows.length > limite;
      const items = temMais ? rows.slice(0, limite) : rows;
      return { items, nextCursor: temMais ? items[items.length - 1]!.id : undefined };
    }),

  // ── DETALHE ──────────────────────────────────────────────────────────────────
  get: publicProcedure
    .input(z.object({ id: z.string().uuid() }))
    .query(async ({ ctx, input }) => {
      const t = await withConta(
        ctx.contaId,
        (tx) => tx.template.findUnique({ where: { id: input.id } }),
        ctx.db,
      );
      if (!t) throw new TRPCError({ code: "NOT_FOUND", message: "template não encontrado" });
      return t;
    }),

  // ── CRIA (só grava se o corpo for válido — bloco balanceado) ────────────────
  create: publicProcedure.input(criarTemplateInput).mutation(async ({ ctx, input }) => {
    const v = validarTemplateDominio(input.corpo);
    if (!v.valido) {
      throw new TRPCError({ code: "BAD_REQUEST", message: `template inválido: ${v.motivo}` });
    }
    return withConta(
      ctx.contaId,
      (tx) =>
        tx.template.create({
          data: { contaId: ctx.contaId, nome: input.nome, corpo: input.corpo, validado: true },
        }),
      ctx.db,
    );
  }),

  // ── EDITA (revalida + sobe version quando o corpo muda) ─────────────────────
  update: publicProcedure.input(editarTemplateInput).mutation(async ({ ctx, input }) => {
    const corpoMuda = input.corpo !== undefined;
    if (corpoMuda) {
      const v = validarTemplateDominio(input.corpo!);
      if (!v.valido) {
        throw new TRPCError({ code: "BAD_REQUEST", message: `template inválido: ${v.motivo}` });
      }
    }
    return withConta(
      ctx.contaId,
      (tx) =>
        tx.template.update({
          where: { id: input.id },
          data: {
            ...(input.nome !== undefined && { nome: input.nome }),
            ...(corpoMuda && {
              corpo: input.corpo!,
              validado: true,
              version: { increment: 1 },
            }),
          },
        }),
      ctx.db,
    );
  }),

  // ── DELETE = ARQUIVAR (soft) ─────────────────────────────────────────────────
  remove: publicProcedure
    .input(z.object({ id: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      return withConta(
        ctx.contaId,
        (tx) =>
          tx.template.update({
            where: { id: input.id },
            data: { estado: "arquivado", arquivadoEm: new Date() },
          }),
        ctx.db,
      );
    }),

  // ── ENABLE / DISABLE ─────────────────────────────────────────────────────────
  enable: publicProcedure
    .input(z.object({ id: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      return withConta(
        ctx.contaId,
        (tx) =>
          tx.template.update({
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
          tx.template.update({
            where: { id: input.id },
            data: { estado: "desabilitado", desabilitadoEm: new Date() },
          }),
        ctx.db,
      );
    }),

  // ── VALIDAR (POST /templates/validar) ───────────────────────────────────────
  // 03-api §6: { corpo } → { ok, erros:[{linha,msg}] }. Usa validarTemplate do
  // domínio (parser de blocos). Não grava nada — é o gate do editor.
  validar: publicProcedure
    .input(z.object({ corpo: z.string() }))
    .mutation(({ input }) => {
      const v = validarTemplateDominio(input.corpo);
      if (v.valido) return { ok: true as const, erros: [] as Array<{ linha: number; msg: string }> };
      return { ok: false as const, erros: [{ linha: 1, msg: v.motivo }] };
    }),

  // ── PREVIEW (POST /templates/preview) ───────────────────────────────────────
  // 03-api §6: { corpo, produto_exemplo?, cupom_exemplo? } → { post }. Render ao
  // vivo "como vai ficar no WhatsApp" via montarPost (função pura do domínio).
  preview: publicProcedure
    .input(previewTemplateInput)
    .mutation(async ({ ctx, input }) => {
      // variáveis do user resolvidas reais (autocomplete do editor casa com a
      // prévia: $slug do template puxa um valor sorteado de verdade).
      const variaveisRaw = await withConta(
        ctx.contaId,
        (tx) =>
          tx.variavel.findMany({
            where: { contaId: ctx.contaId, estado: "ativo" },
            include: { valores: true },
          }),
        ctx.db,
      );
      const variaveis: VariavelLib[] = variaveisRaw.map((v) => ({
        slug: v.slug.replace(/^\$/, ""),
        valores: v.valores.map((x) => x.valor),
      }));

      const pe = input.produtoExemplo;
      const produto: ProdutoCanonico = pe
        ? {
            shopId: pe.shopId !== undefined ? BigInt(pe.shopId) : PRODUTO_EXEMPLO_DEFAULT.shopId,
            itemId: pe.itemId !== undefined ? BigInt(pe.itemId) : PRODUTO_EXEMPLO_DEFAULT.itemId,
            nome: pe.nome ?? PRODUTO_EXEMPLO_DEFAULT.nome,
            preco: pe.preco ?? PRODUTO_EXEMPLO_DEFAULT.preco,
            imagemSegura: pe.imagemSegura ?? PRODUTO_EXEMPLO_DEFAULT.imagemSegura,
            degradado: pe.degradado ?? false,
          }
        : PRODUTO_EXEMPLO_DEFAULT;

      const ce = input.cupomExemplo;
      const cupom: CupomMontagem | null = ce
        ? {
            tipo: ce.tipo,
            valor: ce.valor,
            tetoDesconto: ce.tetoDesconto ?? null,
            codigo: ce.codigo,
            shopIdRestricao:
              ce.shopIdRestricao === undefined || ce.shopIdRestricao === null
                ? null
                : BigInt(ce.shopIdRestricao),
            minimoCompra: ce.minimoCompra ?? null,
            validadeInicio: ce.validadeInicio ? new Date(ce.validadeInicio) : null,
            validadeFim: ce.validadeFim ? new Date(ce.validadeFim) : null,
            ativo: ce.ativo ?? true,
          }
        : null;

      const preview: PreviewConfig = {
        titulo: input.preview?.titulo ?? PREVIEW_DEFAULT.titulo,
        descricao: input.preview?.descricao ?? PREVIEW_DEFAULT.descricao,
        imagem: input.preview?.imagem ?? PREVIEW_DEFAULT.imagem,
        corFundo: input.preview?.corFundo ?? PREVIEW_DEFAULT.corFundo,
      };

      try {
        const { post, templateVersion } = montarPost({
          idPedido: "preview", // semente fixa → prévia estável (sorteio determinístico)
          produto,
          link: "https://exemplo/produto",
          template: { corpo: input.corpo, version: 1 },
          variaveis,
          cupom,
          preview,
          modo: input.modo ?? "card",
        });
        return { post, templateVersion };
      } catch (err) {
        if (err instanceof TemplateMalFormadoError || err instanceof ProdutoInvalidoError) {
          throw new TRPCError({ code: "BAD_REQUEST", message: err.message });
        }
        throw err;
      }
    }),

  // ── TAGS (GET /templates/tags) ──────────────────────────────────────────────
  // Tags do sistema + $variáveis do user → autocomplete do editor.
  tags: publicProcedure.query(async ({ ctx }) => {
    const vars = await withConta(
      ctx.contaId,
      (tx) =>
        tx.variavel.findMany({
          where: { contaId: ctx.contaId, estado: "ativo" },
          select: { slug: true },
          orderBy: { slug: "asc" },
        }),
      ctx.db,
    );
    return {
      sistema: TAGS_SISTEMA.map((t) => `$${t}`),
      variaveis: vars.map((v) => (v.slug.startsWith("$") ? v.slug : `$${v.slug}`)),
    };
  }),
});

// ═════════════════════════════════════════════════════════════════════════════
// VARIÁVEIS (03-api §6) — CRUD + enable/disable + valores (variavel_valor).
// ═════════════════════════════════════════════════════════════════════════════

/** Normaliza o slug: garante o prefixo `$` (a UI usa $saudacao). */
function normalizarSlug(slug: string): string {
  const limpo = slug.trim();
  return limpo.startsWith("$") ? limpo : `$${limpo}`;
}

const criarVariavelInput = z.object({
  slug: z.string().min(1),
  valores: z.array(z.string()).optional(),
});

const editarVariavelInput = z.object({
  id: z.string().uuid(),
  slug: z.string().min(1).optional(),
  // se vier, SUBSTITUI o conjunto de valores (re-sincroniza variavel_valor).
  valores: z.array(z.string()).optional(),
});

const variaveisRouter = router({
  // ── LISTA (com valores) ─────────────────────────────────────────────────────
  list: publicProcedure
    .input(cursorInput.optional())
    .query(async ({ ctx, input }) => {
      const limite = input?.limite ?? 50;
      const rows = await withConta(
        ctx.contaId,
        (tx) =>
          tx.variavel.findMany({
            where: { contaId: ctx.contaId, estado: { not: "arquivado" } },
            include: { valores: true },
            orderBy: [{ criadoEm: "desc" }, { id: "desc" }],
            take: limite + 1,
            ...(input?.cursor ? { cursor: { id: input.cursor }, skip: 1 } : {}),
          }),
        ctx.db,
      );
      const temMais = rows.length > limite;
      const items = temMais ? rows.slice(0, limite) : rows;
      return { items, nextCursor: temMais ? items[items.length - 1]!.id : undefined };
    }),

  // ── DETALHE (com valores) ────────────────────────────────────────────────────
  get: publicProcedure
    .input(z.object({ id: z.string().uuid() }))
    .query(async ({ ctx, input }) => {
      const v = await withConta(
        ctx.contaId,
        (tx) =>
          tx.variavel.findUnique({ where: { id: input.id }, include: { valores: true } }),
        ctx.db,
      );
      if (!v) throw new TRPCError({ code: "NOT_FOUND", message: "variável não encontrada" });
      return v;
    }),

  // ── CRIA (slug único por conta + valores iniciais) ──────────────────────────
  create: publicProcedure.input(criarVariavelInput).mutation(async ({ ctx, input }) => {
    const slug = normalizarSlug(input.slug);
    return withConta(
      ctx.contaId,
      (tx) =>
        tx.variavel.create({
          data: {
            contaId: ctx.contaId,
            slug,
            ...(input.valores && input.valores.length > 0
              ? { valores: { create: input.valores.map((valor) => ({ valor })) } }
              : {}),
          },
          include: { valores: true },
        }),
      ctx.db,
    );
  }),

  // ── EDITA (renomeia slug e/ou re-sincroniza o conjunto de valores) ──────────
  update: publicProcedure.input(editarVariavelInput).mutation(async ({ ctx, input }) => {
    const { id, slug, valores } = input;
    return withConta(
      ctx.contaId,
      async (tx) => {
        // re-sincroniza valores se vier no input (substitui o set inteiro).
        if (valores) {
          await tx.variavelValor.deleteMany({ where: { variavelId: id } });
          if (valores.length > 0) {
            await tx.variavelValor.createMany({
              data: valores.map((valor) => ({ variavelId: id, valor })),
            });
          }
        }
        return tx.variavel.update({
          where: { id },
          data: { ...(slug !== undefined && { slug: normalizarSlug(slug) }) },
          include: { valores: true },
        });
      },
      ctx.db,
    );
  }),

  // ── DELETE = ARQUIVAR (soft) ─────────────────────────────────────────────────
  remove: publicProcedure
    .input(z.object({ id: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      return withConta(
        ctx.contaId,
        (tx) =>
          tx.variavel.update({
            where: { id: input.id },
            data: { estado: "arquivado", arquivadoEm: new Date() },
          }),
        ctx.db,
      );
    }),

  // ── ENABLE / DISABLE ─────────────────────────────────────────────────────────
  enable: publicProcedure
    .input(z.object({ id: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      return withConta(
        ctx.contaId,
        (tx) =>
          tx.variavel.update({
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
          tx.variavel.update({
            where: { id: input.id },
            data: { estado: "desabilitado", desabilitadoEm: new Date() },
          }),
        ctx.db,
      );
    }),

  // ── VALORES (variavel_valor) — listar / adicionar / remover ─────────────────
  valores: router({
    list: publicProcedure
      .input(z.object({ variavelId: z.string().uuid() }))
      .query(async ({ ctx, input }) => {
        const rows = await withConta(
          ctx.contaId,
          (tx) =>
            tx.variavelValor.findMany({
              where: { variavelId: input.variavelId },
              orderBy: { criadoEm: "asc" },
            }),
          ctx.db,
        );
        return { items: rows };
      }),

    add: publicProcedure
      .input(z.object({ variavelId: z.string().uuid(), valor: z.string() }))
      .mutation(async ({ ctx, input }) => {
        return withConta(
          ctx.contaId,
          (tx) =>
            tx.variavelValor.create({
              data: { variavelId: input.variavelId, valor: input.valor },
            }),
          ctx.db,
        );
      }),

    remove: publicProcedure
      .input(z.object({ id: z.string().uuid() }))
      .mutation(async ({ ctx, input }) => {
        await withConta(
          ctx.contaId,
          (tx) => tx.variavelValor.delete({ where: { id: input.id } }),
          ctx.db,
        );
        return { removido: true, id: input.id };
      }),
  }),
});

// ─────────────────────────────────────────────────────────────────────────────
// Router BIBLIOTECA (sub-routers aninhados).
// ─────────────────────────────────────────────────────────────────────────────

export const bibliotecaRouter = router({
  cupons: cuponsRouter,
  templates: templatesRouter,
  variaveis: variaveisRouter,
});
