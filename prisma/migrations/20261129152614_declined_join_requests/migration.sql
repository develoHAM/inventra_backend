/*
  Warnings:

  - A unique constraint covering the columns `[account_id,company_id]` on the table `profiles` will be added. If there are existing duplicate values, this will fail.

*/
-- AlterEnum
ALTER TYPE "membership_change_reason" ADD VALUE 'DECLINED';

-- DropIndex
DROP INDEX "UQ_profiles_account_company";

-- CreateIndex
CREATE UNIQUE INDEX "UQ_profiles_account_company" ON "profiles"("account_id", "company_id") WHERE ((deleted_at IS NULL) AND (status <> ALL (ARRAY['DEACTIVATED'::profile_status, 'REJECTED'::profile_status])));
