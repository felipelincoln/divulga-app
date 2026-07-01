-- Manual queue ordering for the CAMPAIGN gate: a per-round rank on `job`.
-- Same value for every job of a round; = epoch-microseconds at ingest (monotonic
-- append), permuted on reorder. Null = FIFO fallback (blasts never use it).
ALTER TABLE "job" ADD COLUMN IF NOT EXISTS "queue_rank" BIGINT;

-- Backfill existing PENDING campaign jobs from deposited_at (epoch-µs). All jobs
-- of a round share deposited_at, so they get the same rank — the current FIFO
-- order is preserved exactly.
UPDATE "job"
SET "queue_rank" = (EXTRACT(EPOCH FROM "deposited_at") * 1000000)::bigint
WHERE "source" = 'campaign' AND "state" = 'pending' AND "queue_rank" IS NULL;

-- Gate index: pick the next round by manual queue order.
CREATE INDEX IF NOT EXISTS "job_batch_id_queue_rank_idx" ON "job" ("batch_id", "queue_rank");
