// @divulga/db — entrypoint público.
// Reexporta o PrismaClient gerado, o singleton `prisma`, o helper de RLS
// `withConta` e a constante `CONTA_PADRAO`.

export * from "./client.js";

export const PACKAGE_NAME = "@divulga/db";
