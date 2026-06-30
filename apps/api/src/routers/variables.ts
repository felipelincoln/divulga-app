// @divulga/api — VARIABLES router (VariableV2). THIN CALLER over the domain variables
// service (the single owner of variable_v2). CRUD + soft-delete. The pure draw rules
// (drawVariableValue / resolveVariables, FNV) live in @divulga/contracts. Powers the
// campaign template's @-mention picker (system + user variables) + the Variables page.

import { z } from "zod";
import { TRPCError } from "@trpc/server";

import {
  listVariables,
  getVariable,
  createVariable,
  updateVariable,
  archiveVariable,
} from "@divulga/domain";

import { router, publicProcedure } from "../trpc.js";

const variableInput = z.object({
  name: z.string().min(1),
  values: z.array(z.string()).default([]),
});

export const variablesRouter = router({
  list: publicProcedure
    .input(
      z
        .object({
          cursor: z.string().optional(),
          limit: z.number().int().min(1).max(200).optional(),
          search: z.string().optional(),
        })
        .optional()
    )
    .query(({ ctx, input }) => listVariables(ctx.accountId, input ?? {}, ctx.db)),

  get: publicProcedure
    .input(z.object({ id: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      const v = await getVariable(ctx.accountId, input.id, ctx.db);
      if (!v) throw new TRPCError({ code: "NOT_FOUND", message: "variável não encontrada" });
      return v;
    }),

  create: publicProcedure
    .input(variableInput)
    .mutation(({ ctx, input }) => createVariable(ctx.accountId, input, ctx.db)),

  update: publicProcedure
    .input(variableInput.partial().extend({ id: z.string().min(1) }))
    .mutation(({ ctx, input }) => {
      const { id, ...rest } = input;
      return updateVariable(ctx.accountId, id, rest, ctx.db);
    }),

  remove: publicProcedure
    .input(z.object({ id: z.string().min(1) }))
    .mutation(({ ctx, input }) => archiveVariable(ctx.accountId, input.id, ctx.db)),
});
