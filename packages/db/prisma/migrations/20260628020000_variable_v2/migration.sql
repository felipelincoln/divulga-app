-- VARIÁVEIS NOVAS (VariableV2) — textos alternados $name, FOUNDATION (não ligado a nada).
-- Aditivo: `variable`/`variable_value` legados ficam intocados; coexistem até o redesign.

-- CreateTable
CREATE TABLE "variable_v2" (
    "id" TEXT NOT NULL,
    "account_id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "values" TEXT[],
    "archived_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "variable_v2_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "variable_v2_account_id_name_key" ON "variable_v2"("account_id", "name");

-- AddForeignKey
ALTER TABLE "variable_v2" ADD CONSTRAINT "variable_v2_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "account"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Row-Level Security: o loop DO $$ do init só cobriu as tabelas de então; tabela nova
-- precisa de ENABLE + FORCE + policy account_isolation explícita (fail-closed).
ALTER TABLE "variable_v2" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "variable_v2" FORCE ROW LEVEL SECURITY;
CREATE POLICY account_isolation ON "variable_v2"
  USING (account_id = current_setting('app.account_id', true))
  WITH CHECK (account_id = current_setting('app.account_id', true));
