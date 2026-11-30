-- Increment 13: SynergyOne single sign-on (OpenID Connect) and FinTrack sessions.

-- AlterTable
ALTER TABLE "users" ADD COLUMN     "external_subject" TEXT,
ADD COLUMN     "last_sign_in_at" TIMESTAMPTZ(6);

-- CreateTable
CREATE TABLE "auth_sessions" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMPTZ(6) NOT NULL,
    "revoked_at" TIMESTAMPTZ(6),
    "revoked_reason" TEXT,
    "address_hash" TEXT,
    "user_agent" TEXT,

    CONSTRAINT "auth_sessions_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "auth_sessions_user_id_expires_at_idx" ON "auth_sessions"("user_id", "expires_at");

-- CreateIndex
CREATE UNIQUE INDEX "users_external_subject_key" ON "users"("external_subject");

-- AddForeignKey
ALTER TABLE "auth_sessions" ADD CONSTRAINT "auth_sessions_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- A session ends after it starts, and a reason is recorded whenever it is ended early.
ALTER TABLE "auth_sessions" ADD CONSTRAINT "auth_sessions_expiry_after_start" CHECK ("expires_at" > "created_at");
ALTER TABLE "auth_sessions" ADD CONSTRAINT "auth_sessions_revoke_reason" CHECK (("revoked_at" IS NULL) = ("revoked_reason" IS NULL));
