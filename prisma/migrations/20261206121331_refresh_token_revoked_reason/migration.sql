-- CreateEnum
CREATE TYPE "refresh_token_revoked_reason" AS ENUM ('ROTATED', 'LOGGED_OUT', 'SIGNED_OUT');

-- AlterTable
ALTER TABLE "refresh_tokens" ADD COLUMN     "revoked_reason" "refresh_token_revoked_reason";
