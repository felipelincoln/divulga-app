-- Fechamento do loop de feedback terminal da CAMPANHA.
--
-- campanha_link_status: o status do link passa a NASCER em-andamento (semeado com
-- a contagem esperada no fan-out) e FECHAR por agregação dos terminais (✅ só
-- quando TODOS entregam). Precisamos de:
--   - grupos_entregues: separa "terminou" de "entregou" p/ decidir ✅/⚠️/❌;
--   - ciclo_cooldown:   casa o FeedbackTerminal à linha por (campanha×produto×ciclo);
--   - índice de lookup do handler terminal.
ALTER TABLE "campanha_link_status"
  ADD COLUMN "grupos_entregues" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "ciclo_cooldown" BIGINT;

CREATE INDEX "campanha_link_status_campanha_id_produto_canonico_id_ciclo_cooldown_idx"
  ON "campanha_link_status" ("campanha_id", "produto_canonico_id", "ciclo_cooldown");

-- recibo_leitura: o wire onReceipts faz UPSERT por participante (recibos são
-- parciais/repetidos: delivered e depois read). Precisa de chave única.
CREATE UNIQUE INDEX "recibo_leitura_conta_id_message_id_user_lid_key"
  ON "recibo_leitura" ("conta_id", "message_id", "user_lid");
