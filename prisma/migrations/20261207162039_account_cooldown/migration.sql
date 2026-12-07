-- The deletion lock becomes the account's cooldown: the same 7-day window
-- after a password reset or a number change, now also guarding leaving as
-- the last owner and unlinking a login. A rename, not Prisma's drop-and-add:
-- an account inside its window keeps it.
ALTER TABLE "accounts" RENAME COLUMN "deletion_locked_until" TO "cooldown_until";
