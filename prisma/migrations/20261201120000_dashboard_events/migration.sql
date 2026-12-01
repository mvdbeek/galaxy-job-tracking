-- CreateTable
CREATE TABLE "dashboard_events" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "time" DATETIME NOT NULL,
    "label" TEXT NOT NULL,
    "sections" TEXT,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- CreateIndex
CREATE INDEX "dashboard_events_time_idx" ON "dashboard_events"("time");
