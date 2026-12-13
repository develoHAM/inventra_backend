-- The last sign-out everywhere gets a name that says what it is: the time of
-- the latest one, kept after signing in again. A rename, not Prisma's
-- drop-and-add: dropping the column would forget every account's sign-out,
-- and the guard would accept the access tokens issued before it again.
ALTER TABLE "accounts" RENAME COLUMN "signed_out_at" TO "last_signed_out_at";
