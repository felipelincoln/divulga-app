-- KILL THE OUTBOX (vestigial under the GCRA gate): the job is born pending +
-- claimable, so the producer→queue relay/deposit is a no-op. The job IS the queue.
DROP TABLE IF EXISTS "outbox";
