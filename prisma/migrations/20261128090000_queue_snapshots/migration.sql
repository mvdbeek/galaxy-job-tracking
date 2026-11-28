-- CreateTable
CREATE TABLE "queue_snapshots" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "taken_at" DATETIME NOT NULL,
    "state" TEXT NOT NULL,
    "runner" TEXT,
    "tool_id" TEXT NOT NULL,
    "jobs" INTEGER NOT NULL,
    "stale_jobs" INTEGER NOT NULL,
    "histories" INTEGER NOT NULL,
    "oldest_update_time" DATETIME NOT NULL,
    "oldest_create_time" DATETIME NOT NULL,
    "oldest_job_id" TEXT NOT NULL
);

-- CreateIndex
CREATE INDEX "queue_snapshots_taken_at_idx" ON "queue_snapshots"("taken_at");
