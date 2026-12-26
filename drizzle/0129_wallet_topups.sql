-- Self-serve wallet top-ups.
--
-- A brand fills its own balance: it sends the money, uploads the receipt, and the platform confirms or refuses it.
-- The wallet changes at confirmation and only then, so this table carries no balance of its own - the single
-- TRANSFER_IN row in brand_ledger_entries is the money, and this row is the proof and the decision.
--
-- Additive and safe to re-run: two enum types, one table, one nullable column, three indexes.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'wallet_topup_status') THEN
    CREATE TYPE "wallet_topup_status" AS ENUM ('SUBMITTED', 'CONFIRMED', 'CANCELLED');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'wallet_topup_method') THEN
    CREATE TYPE "wallet_topup_method" AS ENUM ('BANK_TRANSFER', 'INSTAPAY', 'DIGITAL_WALLET');
  END IF;
END $$;--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "wallet_topups" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "brand_id" uuid NOT NULL,
  "amount" integer NOT NULL,
  "currency" varchar(3) NOT NULL,
  "method" "wallet_topup_method" NOT NULL,
  "reference" varchar(24) NOT NULL,
  "instapay_address" text,
  "wallet_provider" "wallet_provider",
  "wallet_phone" text,
  "receipt_key" text NOT NULL,
  "status" "wallet_topup_status" DEFAULT 'SUBMITTED' NOT NULL,
  "submitted_by_user_id" uuid,
  "submitted_at" timestamp with time zone DEFAULT now() NOT NULL,
  "decided_by_user_id" uuid,
  "decided_at" timestamp with time zone,
  "statement_reference" text,
  "cancel_reason" text,
  "ledger_entry_id" uuid,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'wallet_topups_brand_id_brands_id_fk') THEN
    ALTER TABLE "wallet_topups" ADD CONSTRAINT "wallet_topups_brand_id_brands_id_fk"
      FOREIGN KEY ("brand_id") REFERENCES "brands"("id") ON DELETE cascade;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'wallet_topups_submitted_by_user_id_users_id_fk') THEN
    ALTER TABLE "wallet_topups" ADD CONSTRAINT "wallet_topups_submitted_by_user_id_users_id_fk"
      FOREIGN KEY ("submitted_by_user_id") REFERENCES "users"("id") ON DELETE set null;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'wallet_topups_decided_by_user_id_users_id_fk') THEN
    ALTER TABLE "wallet_topups" ADD CONSTRAINT "wallet_topups_decided_by_user_id_users_id_fk"
      FOREIGN KEY ("decided_by_user_id") REFERENCES "users"("id") ON DELETE set null;
  END IF;
END $$;--> statement-breakpoint

-- Two rows cannot share a reference, and one top-up cannot become two ledger credits. The second index is the
-- guard that matters: it is what makes a second confirmation a no-op at the database rather than a second credit.
CREATE UNIQUE INDEX IF NOT EXISTS "wallet_topups_reference_uq" ON "wallet_topups" ("reference");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "wallet_topups_brand_idx" ON "wallet_topups" ("brand_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "wallet_topups_status_idx" ON "wallet_topups" ("status");--> statement-breakpoint

ALTER TABLE "brand_ledger_entries" ADD COLUMN IF NOT EXISTS "topup_id" uuid;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "brand_ledger_topup_idx" ON "brand_ledger_entries" ("topup_id");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "brand_ledger_topup_uq" ON "brand_ledger_entries" ("topup_id") WHERE "kind" = 'TRANSFER_IN';
