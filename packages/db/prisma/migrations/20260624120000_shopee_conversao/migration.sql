-- Conversão Shopee fim-a-fim: enforce do intervalo_seg por rate_key (C4) +
-- mapa inverso subId1→campanha p/ a reconciliação de comissão (C9).

-- CreateTable: enforce do intervalo_seg por chave de ritmo (C4).
CREATE TABLE "rate_key_liberacao" (
    "conta_id" TEXT NOT NULL,
    "rate_key" TEXT NOT NULL,
    "ultima_em" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "rate_key_liberacao_pkey" PRIMARY KEY ("conta_id","rate_key")
);

-- CreateTable: mapa inverso subId1→campanha, append-only por conta (C9).
CREATE TABLE "subid_campanha_mapa" (
    "conta_id" TEXT NOT NULL,
    "subid1" TEXT NOT NULL,
    "campanha_id" TEXT NOT NULL,
    "criado_em" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "subid_campanha_mapa_pkey" PRIMARY KEY ("conta_id","subid1")
);

-- CreateIndex
CREATE INDEX "subid_campanha_mapa_campanha_id_idx" ON "subid_campanha_mapa"("campanha_id");

-- AddForeignKey
ALTER TABLE "rate_key_liberacao" ADD CONSTRAINT "rate_key_liberacao_conta_id_fkey" FOREIGN KEY ("conta_id") REFERENCES "conta"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "subid_campanha_mapa" ADD CONSTRAINT "subid_campanha_mapa_conta_id_fkey" FOREIGN KEY ("conta_id") REFERENCES "conta"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "subid_campanha_mapa" ADD CONSTRAINT "subid_campanha_mapa_campanha_id_fkey" FOREIGN KEY ("campanha_id") REFERENCES "campanha"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Row-Level Security: as duas tabelas têm conta_id → mesmo isolamento das demais
-- (a migration de RLS roda uma DO-block 1×; tabelas NOVAS precisam repetir aqui).
ALTER TABLE "rate_key_liberacao" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "rate_key_liberacao" FORCE ROW LEVEL SECURITY;
CREATE POLICY conta_isolation ON "rate_key_liberacao"
  USING (conta_id = current_setting('app.conta_id', true))
  WITH CHECK (conta_id = current_setting('app.conta_id', true));

ALTER TABLE "subid_campanha_mapa" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "subid_campanha_mapa" FORCE ROW LEVEL SECURITY;
CREATE POLICY conta_isolation ON "subid_campanha_mapa"
  USING (conta_id = current_setting('app.conta_id', true))
  WITH CHECK (conta_id = current_setting('app.conta_id', true));
