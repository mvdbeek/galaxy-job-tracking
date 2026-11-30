-- AlterTable
ALTER TABLE "jobs" ADD COLUMN "details_error" TEXT;

-- Error jobs without details were retried before this column existed; keep
-- retrying them.
UPDATE "jobs" SET "details_error" = 'not fetched before details_error existed'
WHERE "details_fetched_at" IS NULL AND "state" = 'error';
