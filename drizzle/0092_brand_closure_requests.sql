-- A brand's request to leave, and the wallet balance it is owed when it asks.
--
-- The balance is stored per currency at the moment of the request, not derived at review time: the manual review
-- has to see what was owed when the brand asked, not what is left after the days in between. The status is four
-- values rather than a boolean because "someone looked at it" and "the money went back" are different facts.
--
-- One open request per brand, enforced by a partial unique index: two open requests for one brand is two people
-- reviewing the same money.
--
-- Guarded like every migration since 0074 - production's schema does not have to match the journal, and a
-- migration that assumes a table exists has already taken the platform down once.
DO $$
BEGIN
  IF to_regclass('public.brand_closure_requests') IS NULL THEN
    CREATE TYPE "brand_closure_status" AS ENUM ('PENDING', 'REVIEWED', 'RETURNED', 'WITHDRAWN');
    CREATE TABLE "brand_closure_requests" (
      "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
      "brand_id" uuid NOT NULL,
      "requested_by_user_id" uuid,
      "reason" text,
      "balance" jsonb DEFAULT '[]'::jsonb NOT NULL,
      "status" "brand_closure_status" DEFAULT 'PENDING' NOT NULL,
      "reviewed_by_user_id" uuid,
      "reviewed_at" timestamp with time zone,
      "refund_entry_id" uuid,
      "withdrawn_at" timestamp with time zone,
      "created_at" timestamp with time zone DEFAULT now() NOT NULL,
      "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
      CONSTRAINT "brand_closure_requests_brand_id_brands_id_fk" FOREIGN KEY ("brand_id") REFERENCES "brands"("id") ON DELETE cascade,
      CONSTRAINT "brand_closure_requests_requested_by_user_id_users_id_fk" FOREIGN KEY ("requested_by_user_id") REFERENCES "users"("id") ON DELETE set null,
      CONSTRAINT "brand_closure_requests_reviewed_by_user_id_users_id_fk" FOREIGN KEY ("reviewed_by_user_id") REFERENCES "users"("id") ON DELETE set null,
      CONSTRAINT "brand_closure_requests_refund_entry_id_brand_ledger_entries_id_fk" FOREIGN KEY ("refund_entry_id") REFERENCES "brand_ledger_entries"("id") ON DELETE set null
    );
    CREATE UNIQUE INDEX "brand_closure_requests_open_uq" ON "brand_closure_requests" ("brand_id") WHERE "status" = 'PENDING';
    CREATE INDEX "brand_closure_requests_brand_idx" ON "brand_closure_requests" ("brand_id", "created_at");
  END IF;
END $$;
