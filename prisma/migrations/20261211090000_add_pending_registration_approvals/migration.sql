CREATE TABLE "pending_registration_approvals" (
    "id" TEXT NOT NULL,
    "activity_id" TEXT NOT NULL,
    "user_email" TEXT NOT NULL,
    "finalize_at" TIMESTAMP(3) NOT NULL,
    "finalized_at" TIMESTAMP(3),
    CONSTRAINT "pending_registration_approvals_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "pending_registration_approvals_activity_id_user_email_key"
    ON "pending_registration_approvals"("activity_id", "user_email");

ALTER TABLE "pending_registration_approvals"
    ADD CONSTRAINT "pending_registration_approvals_activity_id_user_email_fkey"
    FOREIGN KEY ("activity_id", "user_email")
    REFERENCES "registrations"("activity_id", "user_email") ON DELETE CASCADE ON UPDATE CASCADE;
