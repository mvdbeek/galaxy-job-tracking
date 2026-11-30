-- CreateTable
CREATE TABLE "jobs" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "tool_id" TEXT NOT NULL,
    "tool_version" TEXT,
    "state" TEXT NOT NULL,
    "created_time" DATETIME NOT NULL,
    "updated_time" DATETIME NOT NULL,
    "handler" TEXT,
    "destination" TEXT,
    "job_runner_name" TEXT,
    "job_runner_external_id" TEXT,
    "destination_params" TEXT,
    "history_id" TEXT,
    "user_id" TEXT,
    "command_line" TEXT,
    "exit_code" INTEGER,
    "traceback" TEXT,
    "info" TEXT,
    "run_start_time" DATETIME,
    "run_end_time" DATETIME,
    "details_fetched_at" DATETIME
);

-- CreateTable
CREATE TABLE "job_errors" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "job_id" TEXT NOT NULL,
    "stderr" TEXT,
    "stdout" TEXT,
    "error_type" TEXT,
    "error_message" TEXT,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "job_errors_job_id_fkey" FOREIGN KEY ("job_id") REFERENCES "jobs" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "job_metrics" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "job_id" TEXT NOT NULL,
    "metric_type" TEXT NOT NULL,
    "metric_name" TEXT NOT NULL,
    "metric_value" TEXT NOT NULL,
    "metric_unit" TEXT,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "job_metrics_job_id_fkey" FOREIGN KEY ("job_id") REFERENCES "jobs" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "job_aggregates" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "time_window" DATETIME NOT NULL,
    "tool_id" TEXT NOT NULL,
    "handler" TEXT,
    "destination" TEXT,
    "success_count" INTEGER NOT NULL,
    "error_count" INTEGER NOT NULL,
    "total_count" INTEGER NOT NULL,
    "error_rate" REAL NOT NULL,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- CreateTable
CREATE TABLE "processing_status" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "last_processed_time" DATETIME NOT NULL,
    "processing_type" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'active',
    "updated_at" DATETIME NOT NULL
);

-- CreateIndex
CREATE INDEX "jobs_tool_id_idx" ON "jobs"("tool_id");

-- CreateIndex
CREATE INDEX "jobs_state_idx" ON "jobs"("state");

-- CreateIndex
CREATE INDEX "jobs_created_time_idx" ON "jobs"("created_time");

-- CreateIndex
CREATE INDEX "jobs_updated_time_idx" ON "jobs"("updated_time");

-- CreateIndex
CREATE INDEX "jobs_handler_idx" ON "jobs"("handler");

-- CreateIndex
CREATE INDEX "jobs_destination_idx" ON "jobs"("destination");

-- CreateIndex
CREATE INDEX "jobs_job_runner_name_idx" ON "jobs"("job_runner_name");

-- CreateIndex
CREATE UNIQUE INDEX "job_errors_job_id_key" ON "job_errors"("job_id");

-- CreateIndex
CREATE INDEX "job_errors_error_type_idx" ON "job_errors"("error_type");

-- CreateIndex
CREATE INDEX "job_metrics_metric_type_idx" ON "job_metrics"("metric_type");

-- CreateIndex
CREATE INDEX "job_metrics_metric_name_idx" ON "job_metrics"("metric_name");

-- CreateIndex
CREATE UNIQUE INDEX "job_metrics_job_id_metric_type_metric_name_key" ON "job_metrics"("job_id", "metric_type", "metric_name");

-- CreateIndex
CREATE INDEX "job_aggregates_time_window_idx" ON "job_aggregates"("time_window");

-- CreateIndex
CREATE INDEX "job_aggregates_tool_id_idx" ON "job_aggregates"("tool_id");

-- CreateIndex
CREATE INDEX "job_aggregates_error_rate_idx" ON "job_aggregates"("error_rate");

-- CreateIndex
CREATE UNIQUE INDEX "job_aggregates_time_window_tool_id_handler_destination_key" ON "job_aggregates"("time_window", "tool_id", "handler", "destination");

-- CreateIndex
CREATE UNIQUE INDEX "processing_status_processing_type_key" ON "processing_status"("processing_type");
