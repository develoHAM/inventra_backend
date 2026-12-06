-- AlterTable
ALTER TABLE "accounts" ADD COLUMN     "deletion_locked_until" TIMESTAMPTZ(6);
