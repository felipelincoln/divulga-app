-- DropIndex
DROP INDEX "redirect_wrapper_batch_id_grupo_id_key";

-- AlterTable
ALTER TABLE "redirect_wrapper" ADD COLUMN     "produto_canonico_id" TEXT NOT NULL DEFAULT '';

-- CreateIndex
CREATE UNIQUE INDEX "redirect_wrapper_batch_id_grupo_id_produto_canonico_id_key" ON "redirect_wrapper"("batch_id", "grupo_id", "produto_canonico_id");

-- RenameIndex
ALTER INDEX "campanha_link_status_campanha_id_produto_canonico_id_ciclo_cool" RENAME TO "campanha_link_status_campanha_id_produto_canonico_id_ciclo__idx";

