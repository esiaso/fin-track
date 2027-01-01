-- Username and password sign-in, next to SynergyOne single sign-on (A-PWD-01..06).

-- CreateEnum
CREATE TYPE "SignInMethod" AS ENUM ('SSO', 'PASSWORD');

-- AlterEnum
ALTER TYPE "AccessRequestKind" ADD VALUE 'PASSWORD';

-- AlterTable
ALTER TABLE "auth_sessions" ADD COLUMN     "method" "SignInMethod" NOT NULL DEFAULT 'SSO';

-- AlterTable
ALTER TABLE "users" ADD COLUMN     "username" TEXT,
ADD COLUMN     "password_hash" TEXT,
ADD COLUMN     "password_set_at" TIMESTAMPTZ(6),
ADD COLUMN     "password_expires_at" TIMESTAMPTZ(6),
ADD COLUMN     "failed_sign_ins" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "locked_until" TIMESTAMPTZ(6);

-- CreateIndex
CREATE UNIQUE INDEX "users_username_key" ON "users"("username");

-- Usernames are stored in lower case and can never be mistaken for an email address.
ALTER TABLE "users" ADD CONSTRAINT "users_username_shape" CHECK ("username" ~ '^[a-z0-9][a-z0-9._-]{2,39}$');
-- Only a scrypt hash is ever stored, and a temporary password always has an end date to go with it.
ALTER TABLE "users" ADD CONSTRAINT "users_password_hash_shape" CHECK ("password_hash" LIKE 'scrypt$%');
ALTER TABLE "users" ADD CONSTRAINT "users_password_dates" CHECK (("password_hash" IS NULL) = ("password_set_at" IS NULL) AND ("password_expires_at" IS NULL OR "password_hash" IS NOT NULL));

-- A temporary password is asked for and approved like any other access change; it names no role.
-- (Compared as text: a new enum value cannot be used in the transaction that adds it.)
ALTER TABLE "access_requests" DROP CONSTRAINT "access_requests_role_shape";
ALTER TABLE "access_requests" ADD CONSTRAINT "access_requests_role_shape" CHECK (("kind"::text IN ('ENABLE', 'PASSWORD')) = ("role" IS NULL));
