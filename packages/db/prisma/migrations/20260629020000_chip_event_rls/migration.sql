-- RLS for chip_event: the init RLS loop only covered tables existing at that time, so
-- every NEW per-account table must declare it explicitly (like product_inventory /
-- coupon_v2 / variable_v2). The app connects as the table owner, so without FORCE the
-- owner would bypass the policy (fail-open). ENABLE + FORCE + account_isolation =
-- fail-closed when app.account_id isn't set.

ALTER TABLE "chip_event" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "chip_event" FORCE ROW LEVEL SECURITY;
CREATE POLICY account_isolation ON "chip_event"
  USING (account_id = current_setting('app.account_id', true))
  WITH CHECK (account_id = current_setting('app.account_id', true));
