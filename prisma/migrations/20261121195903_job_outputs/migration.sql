-- CreateTable
CREATE TABLE "job_outputs" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "job_id" TEXT NOT NULL,
    "dataset_id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "file_size" BIGINT,
    "state" TEXT,
    "extension" TEXT,
    "deleted" BOOLEAN NOT NULL DEFAULT false,
    "purged" BOOLEAN NOT NULL DEFAULT false,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "job_outputs_job_id_fkey" FOREIGN KEY ("job_id") REFERENCES "jobs" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateIndex
CREATE INDEX "job_outputs_file_size_idx" ON "job_outputs"("file_size");

-- CreateIndex
CREATE UNIQUE INDEX "job_outputs_job_id_dataset_id_key" ON "job_outputs"("job_id", "dataset_id");
