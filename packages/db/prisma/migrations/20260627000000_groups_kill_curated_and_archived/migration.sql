UPDATE "group" SET membership = 'active' WHERE membership = 'curated';
UPDATE "group" SET state = 'disabled', desabilitado_em = COALESCE(desabilitado_em, arquivado_em, now()), arquivado_em = NULL WHERE state = 'archived';
ALTER TYPE "GroupMembership" RENAME TO "GroupMembership_old";
CREATE TYPE "GroupMembership" AS ENUM ('discovered','active','left','full','ineligible');
ALTER TABLE "group" ALTER COLUMN membership DROP DEFAULT, ALTER COLUMN membership TYPE "GroupMembership" USING (membership::text::"GroupMembership"), ALTER COLUMN membership SET DEFAULT 'discovered';
DROP TYPE "GroupMembership_old";
