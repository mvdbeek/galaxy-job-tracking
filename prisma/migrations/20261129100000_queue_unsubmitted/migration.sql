-- AlterTable
ALTER TABLE "queue_snapshots" ADD COLUMN "oldest_unsubmitted_time" DATETIME;
ALTER TABLE "queue_snapshots" ADD COLUMN "unsubmitted_jobs" INTEGER;
