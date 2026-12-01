-- AlterTable
ALTER TABLE "job_errors" ADD COLUMN "cause" TEXT;
ALTER TABLE "job_errors" ADD COLUMN "cause_basis" TEXT;
ALTER TABLE "job_errors" ADD COLUMN "signature" TEXT;
ALTER TABLE "job_errors" ADD COLUMN "key_line" TEXT;

-- CreateIndex
CREATE INDEX "job_errors_cause_idx" ON "job_errors"("cause");
CREATE INDEX "job_errors_signature_idx" ON "job_errors"("signature");

-- CreateTable
CREATE TABLE "error_signatures" (
    "signature" TEXT NOT NULL PRIMARY KEY,
    "tool_id" TEXT NOT NULL,
    "key_line" TEXT NOT NULL,
    "cause" TEXT NOT NULL,
    "confidence" REAL NOT NULL,
    "reason" TEXT NOT NULL,
    "model" TEXT NOT NULL,
    "classified_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
