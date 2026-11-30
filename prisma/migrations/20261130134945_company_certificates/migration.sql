/*
  Warnings:

  - A unique constraint covering the columns `[tax_id]` on the table `companies` will be added. If there are existing duplicate values, this will fail.

*/
-- DropIndex
DROP INDEX "UQ_companies_tax_id";

-- AlterTable
ALTER TABLE "companies" ADD COLUMN     "approved_at" TIMESTAMPTZ(6),
ADD COLUMN     "certificate_key" VARCHAR(255);

-- AlterTable
ALTER TABLE "membership_changes" ADD COLUMN     "message" VARCHAR(500);

-- Backfill (hand-written, before anything applies this migration): every
-- existing company that isn't waiting was approved at some point, so it keeps
-- its tax ID. "Waiting" = its OWNER profile is still PENDING_APPROVAL. A
-- closed company we can't tell apart (withdrawn before approval, or closed
-- after it) is marked approved too, so it keeps its number: the safe
-- direction. It runs before the index below, so the index is built on it.
UPDATE "companies" c
SET "approved_at" = c."created_at"
WHERE NOT EXISTS (
  SELECT 1
  FROM "profiles" p
  JOIN "roles" r ON r."id" = p."role_id"
  WHERE p."company_id" = c."id"
    AND r."code" = 'OWNER'
    AND p."status" = 'PENDING_APPROVAL'
);

-- CreateIndex
CREATE UNIQUE INDEX "UQ_companies_tax_id" ON "companies"("tax_id") WHERE ((approved_at IS NOT NULL) OR (deleted_at IS NULL));
