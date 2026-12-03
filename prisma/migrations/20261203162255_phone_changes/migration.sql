/*
  Warnings:

  - Added the required column `purpose` to the `email_verifications` table without a default value. This is not possible if the table is not empty.

*/
-- CreateEnum
CREATE TYPE "email_verification_purpose" AS ENUM ('SIGNUP', 'ADD_PASSWORD', 'CONTACT_EMAIL', 'RESET_PASSWORD');

-- AlterEnum
ALTER TYPE "phone_verification_purpose" ADD VALUE 'CHANGE_PHONE';

-- AlterTable (hand-edited): existing rows (short-lived codes, expired within
-- minutes) take CONTACT_EMAIL; then the default goes, so every new code must
-- name its purpose.
ALTER TABLE "email_verifications" ADD COLUMN     "purpose" "email_verification_purpose" NOT NULL DEFAULT 'CONTACT_EMAIL';
ALTER TABLE "email_verifications" ALTER COLUMN "purpose" DROP DEFAULT;

-- CreateTable
CREATE TABLE "email_lookups" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "phone" VARCHAR(20) NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "email_lookups_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "IDX_email_lookups_phone_created" ON "email_lookups"("phone", "created_at");
