-- Increment 14: users and roles administration with maker-checker.

-- CreateEnum
CREATE TYPE "AccessRequestKind" AS ENUM ('GRANT', 'REVOKE', 'ENABLE');

-- CreateEnum
CREATE TYPE "AccessRequestStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED', 'CANCELLED');

-- AlterTable
ALTER TABLE "role_assignments" ADD COLUMN     "access_request_id" UUID,
ADD COLUMN     "granted_at" TIMESTAMPTZ(6) DEFAULT CURRENT_TIMESTAMP;

-- AlterTable
ALTER TABLE "users" ADD COLUMN     "disabled_at" TIMESTAMPTZ(6),
ADD COLUMN     "disabled_reason" TEXT;

-- CreateTable
CREATE TABLE "access_requests" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "kind" "AccessRequestKind" NOT NULL,
    "role" TEXT,
    "company_id" UUID,
    "facility_id" UUID,
    "justification" TEXT NOT NULL,
    "conflicts" JSONB NOT NULL DEFAULT '[]',
    "status" "AccessRequestStatus" NOT NULL DEFAULT 'PENDING',
    "requested_by" UUID NOT NULL,
    "requested_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "decided_by" UUID,
    "decided_at" TIMESTAMPTZ(6),
    "decision_note" TEXT,

    CONSTRAINT "access_requests_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "access_requests_status_requested_at_idx" ON "access_requests"("status", "requested_at");

-- CreateIndex
CREATE INDEX "access_requests_user_id_idx" ON "access_requests"("user_id");

-- Who granted a role and through which request.
ALTER TABLE "role_assignments" ADD CONSTRAINT "role_assignments_access_request_fkey" FOREIGN KEY ("access_request_id") REFERENCES "access_requests"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "access_requests" ADD CONSTRAINT "access_requests_user_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- A grant or revoke names a role; an enable does not. Nobody decides a request they made, or one about themselves.
ALTER TABLE "access_requests" ADD CONSTRAINT "access_requests_role_shape" CHECK (("kind" = 'ENABLE') = ("role" IS NULL));
ALTER TABLE "access_requests" ADD CONSTRAINT "access_requests_maker_checker" CHECK ("decided_by" IS NULL OR ("decided_by" <> "requested_by" AND "decided_by" <> "user_id"));
ALTER TABLE "access_requests" ADD CONSTRAINT "access_requests_not_self" CHECK ("requested_by" <> "user_id");
ALTER TABLE "access_requests" ADD CONSTRAINT "access_requests_decided" CHECK (("status" = 'PENDING') = ("decided_at" IS NULL));

-- One open request per change.
CREATE UNIQUE INDEX "access_requests_one_pending" ON "access_requests" ("user_id", "kind", COALESCE("role", ''), COALESCE("company_id", '00000000-0000-0000-0000-000000000000'::uuid), COALESCE("facility_id", '00000000-0000-0000-0000-000000000000'::uuid)) WHERE "status" = 'PENDING';
