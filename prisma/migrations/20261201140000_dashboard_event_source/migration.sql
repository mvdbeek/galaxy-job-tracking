-- AlterTable
ALTER TABLE "dashboard_events" ADD COLUMN "source" TEXT;
ALTER TABLE "dashboard_events" ADD COLUMN "url" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "dashboard_events_source_key" ON "dashboard_events"("source");
