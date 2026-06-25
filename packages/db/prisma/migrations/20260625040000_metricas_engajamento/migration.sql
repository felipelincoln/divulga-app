-- CreateEnum
CREATE TYPE "MembroAcao" AS ENUM ('entrou', 'saiu');

-- DropIndex
DROP INDEX "recibo_leitura_conta_id_message_id_user_lid_key";

-- AlterTable
ALTER TABLE "conta" ADD COLUMN     "metrica_salt" TEXT NOT NULL DEFAULT '';

-- AlterTable
ALTER TABLE "recibo_leitura" DROP COLUMN "user_lid",
ADD COLUMN     "user_hash" TEXT NOT NULL;

-- CreateTable
CREATE TABLE "grupo_membro" (
    "conta_id" TEXT NOT NULL,
    "grupo_id" TEXT NOT NULL,
    "user_hash" TEXT NOT NULL,
    "criado_em" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "grupo_membro_pkey" PRIMARY KEY ("grupo_id","user_hash")
);

-- CreateTable
CREATE TABLE "membro_evento" (
    "id" TEXT NOT NULL,
    "conta_id" TEXT NOT NULL,
    "grupo_id" TEXT NOT NULL,
    "user_hash" TEXT NOT NULL,
    "acao" "MembroAcao" NOT NULL,
    "ts" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "membro_evento_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "grupo_membro_conta_id_idx" ON "grupo_membro"("conta_id");

-- CreateIndex
CREATE INDEX "grupo_membro_grupo_id_idx" ON "grupo_membro"("grupo_id");

-- CreateIndex
CREATE INDEX "membro_evento_conta_id_grupo_id_ts_idx" ON "membro_evento"("conta_id", "grupo_id", "ts");

-- CreateIndex
CREATE INDEX "membro_evento_conta_id_ts_idx" ON "membro_evento"("conta_id", "ts");

-- CreateIndex
CREATE INDEX "recibo_leitura_conta_id_criado_em_idx" ON "recibo_leitura"("conta_id", "criado_em");

-- CreateIndex
CREATE UNIQUE INDEX "recibo_leitura_conta_id_message_id_user_hash_key" ON "recibo_leitura"("conta_id", "message_id", "user_hash");


-- ── RLS — tabelas novas precisam de ENABLE/FORCE/POLICY explícitos. O DO-block
-- da migração _rls roda 1× e NÃO cobre tabelas criadas depois (ver shopee_conversao).
ALTER TABLE "grupo_membro" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "grupo_membro" FORCE ROW LEVEL SECURITY;
CREATE POLICY conta_isolation ON "grupo_membro"
  USING (conta_id = current_setting('app.conta_id', true))
  WITH CHECK (conta_id = current_setting('app.conta_id', true));

ALTER TABLE "membro_evento" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "membro_evento" FORCE ROW LEVEL SECURITY;
CREATE POLICY conta_isolation ON "membro_evento"
  USING (conta_id = current_setting('app.conta_id', true))
  WITH CHECK (conta_id = current_setting('app.conta_id', true));

-- ── Backfill do salt p/ contas EXISTENTES sem salt (deploy de upgrade). Em deploy
-- novo o seed já gera. Owner desliga FORCE temporariamente p/ alcançar todas as
-- linhas (UPDATE sob FORCE sem app.conta_id afetaria 0). gen_random_bytes = crypto.
CREATE EXTENSION IF NOT EXISTS pgcrypto;
ALTER TABLE "conta" NO FORCE ROW LEVEL SECURITY;
UPDATE "conta" SET "metrica_salt" = encode(gen_random_bytes(32), 'hex') WHERE "metrica_salt" = '';
ALTER TABLE "conta" FORCE ROW LEVEL SECURITY;
