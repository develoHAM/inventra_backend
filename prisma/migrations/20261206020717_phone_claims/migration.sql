-- DropIndex
DROP INDEX "UQ_accounts_phone";

-- CreateTable
CREATE TABLE "phone_claims" (
    "phone" VARCHAR(20) NOT NULL,
    "account_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "phone_claims_pkey" PRIMARY KEY ("phone")
);

-- CreateIndex
CREATE INDEX "IDX_phone_claims_account" ON "phone_claims"("account_id");

-- CreateIndex
CREATE INDEX "IDX_accounts_phone" ON "accounts"("phone") WHERE (deleted_at IS NULL);

-- AddForeignKey
ALTER TABLE "phone_claims" ADD CONSTRAINT "phone_claims_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Backfill (hand-added): every live account claims the number it has. It
-- can't conflict: UQ_accounts_phone kept live numbers unique until now.
INSERT INTO "phone_claims" ("phone", "account_id")
SELECT "phone", "id" FROM "accounts" WHERE "deleted_at" IS NULL;
