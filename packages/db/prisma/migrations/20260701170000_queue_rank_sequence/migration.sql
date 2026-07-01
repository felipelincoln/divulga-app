-- queue_rank must be STRICTLY UNIQUE per round (the Fila reorder permutes rank
-- values — collisions silently defeat it). getTime()*1000 is only ms-resolution
-- and same-ms ingests collided. Switch to a dedicated sequence: one nextval per
-- round, unique + monotonic.
CREATE SEQUENCE IF NOT EXISTS "job_queue_rank_seq";

-- Re-rank the existing PENDING campaign rounds from the sequence, one value per
-- round, in the current FIFO order (deposited_at, seq) so nothing visibly reorders.
DO $$
DECLARE r RECORD; v BIGINT;
BEGIN
  FOR r IN
    SELECT round_key FROM "job"
    WHERE source = 'campaign' AND state = 'pending' AND round_key IS NOT NULL
    GROUP BY round_key
    ORDER BY MIN(deposited_at), MIN(seq)
  LOOP
    v := nextval('job_queue_rank_seq');
    UPDATE "job" SET queue_rank = v
    WHERE round_key = r.round_key AND source = 'campaign' AND state = 'pending';
  END LOOP;
END $$;
