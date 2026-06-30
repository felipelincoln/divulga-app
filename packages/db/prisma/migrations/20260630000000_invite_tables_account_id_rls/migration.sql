-- RLS scaffolding for invite_link_group + group_invite_cache. These two tables had
-- NO account_id column, so the init's RLS loop (keyed on the account_id column) never
-- covered them — unlike every other tenant table. This migration backfills account_id
-- and applies ENABLE/FORCE RLS + the account_isolation policy, mirroring
-- 20260629020000_chip_event_rls, so they are CONSISTENT with the rest of the schema.
--
-- IMPORTANT: these policies (like all the others) only take effect once the app
-- connects as a NON-SUPERUSER, NON-BYPASSRLS role. The current `divulga` role is a
-- Postgres SUPERUSER and bypasses RLS unconditionally (FORCE only constrains a
-- non-superuser owner) — so tenant isolation is NOT enforced at runtime until the
-- DATABASE_URL points at a dedicated `divulga_app` role (NOSUPERUSER NOBYPASSRLS with
-- DML grants). This migration makes these tables correct; it does not, by itself,
-- close the runtime leak — that requires the role change (an app-wide ops task).
--
-- Backfill runs BEFORE enabling RLS (no app.account_id is set during migration, so
-- the policy would otherwise filter every row). FORCE is set for parity with the rest
-- of the schema (it constrains a non-superuser owner).

-- ── invite_link_group ────────────────────────────────────────────────────────
ALTER TABLE "invite_link_group" ADD COLUMN "account_id" TEXT;

UPDATE "invite_link_group" ilg
   SET "account_id" = il."account_id"
  FROM "invite_link" il
 WHERE il."id" = ilg."invite_link_id";

ALTER TABLE "invite_link_group" ALTER COLUMN "account_id" SET NOT NULL;

ALTER TABLE "invite_link_group"
  ADD CONSTRAINT "invite_link_group_account_id_fkey"
  FOREIGN KEY ("account_id") REFERENCES "account"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE INDEX "invite_link_group_account_id_idx" ON "invite_link_group"("account_id");

ALTER TABLE "invite_link_group" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "invite_link_group" FORCE ROW LEVEL SECURITY;
CREATE POLICY account_isolation ON "invite_link_group"
  USING ("account_id" = current_setting('app.account_id', true))
  WITH CHECK ("account_id" = current_setting('app.account_id', true));

-- ── group_invite_cache ───────────────────────────────────────────────────────
ALTER TABLE "group_invite_cache" ADD COLUMN "account_id" TEXT;

UPDATE "group_invite_cache" gic
   SET "account_id" = g."account_id"
  FROM "group" g
 WHERE g."id" = gic."group_id";

ALTER TABLE "group_invite_cache" ALTER COLUMN "account_id" SET NOT NULL;

ALTER TABLE "group_invite_cache"
  ADD CONSTRAINT "group_invite_cache_account_id_fkey"
  FOREIGN KEY ("account_id") REFERENCES "account"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE INDEX "group_invite_cache_account_id_idx" ON "group_invite_cache"("account_id");

ALTER TABLE "group_invite_cache" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "group_invite_cache" FORCE ROW LEVEL SECURITY;
CREATE POLICY account_isolation ON "group_invite_cache"
  USING ("account_id" = current_setting('app.account_id', true))
  WITH CHECK ("account_id" = current_setting('app.account_id', true));
