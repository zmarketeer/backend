-- The brand's wallet: every movement of a brand's money, written once and never edited.
--
-- There is no balance column, on purpose. The balance is the sum of these rows, computed on every read,
-- so the wallet cannot drift from the ledger it is drawn from. Five kinds, and each is a real movement
-- with a reason a brand can read:
--   TRANSFER_IN  the platform received the brand's bank transfer and approved it
--   SPEND        a campaign was paid for out of the balance instead of a transfer
--   RELEASE      a campaign closed and gave back what it never spent
--   RETURN       a settlement row was voided, so its money came back at the moment of the void
--   REFUND       support returned money to the brand's bank account, on the brand's request
CREATE TYPE "public"."brand_ledger_kind" AS ENUM('TRANSFER_IN', 'SPEND', 'RELEASE', 'RETURN', 'REFUND');--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "brand_ledger_entries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"brand_id" uuid NOT NULL,
	"currency" varchar(3) NOT NULL,
	"kind" "brand_ledger_kind" NOT NULL,
	"amount" integer NOT NULL,
	"campaign_id" uuid,
	"payment_id" uuid,
	"settlement_id" uuid,
	"reason" text NOT NULL,
	"external_ref" text,
	"actor_user_id" uuid,
	"occurred_at" timestamp with time zone DEFAULT now() NOT NULL,
	"reversal_of_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
ALTER TABLE "brand_ledger_entries" ADD CONSTRAINT "brand_ledger_entries_brand_id_brands_id_fk" FOREIGN KEY ("brand_id") REFERENCES "public"."brands"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "brand_ledger_entries" ADD CONSTRAINT "brand_ledger_entries_campaign_id_campaigns_id_fk" FOREIGN KEY ("campaign_id") REFERENCES "public"."campaigns"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "brand_ledger_entries" ADD CONSTRAINT "brand_ledger_entries_payment_id_campaign_payments_id_fk" FOREIGN KEY ("payment_id") REFERENCES "public"."campaign_payments"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "brand_ledger_entries" ADD CONSTRAINT "brand_ledger_entries_settlement_id_settlements_id_fk" FOREIGN KEY ("settlement_id") REFERENCES "public"."settlements"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "brand_ledger_entries" ADD CONSTRAINT "brand_ledger_entries_actor_user_id_users_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "brand_ledger_brand_idx" ON "brand_ledger_entries" ("brand_id");--> statement-breakpoint
CREATE INDEX "brand_ledger_campaign_idx" ON "brand_ledger_entries" ("campaign_id");--> statement-breakpoint
-- A campaign gives its unspent money back once, and a voided settlement returns its money once. Both are
-- enforced by the database rather than by a check in the service, so a retried request or two admins
-- pressing at the same moment cannot credit the same money twice.
CREATE UNIQUE INDEX "brand_ledger_release_uq" ON "brand_ledger_entries" ("campaign_id") WHERE "kind" = 'RELEASE';--> statement-breakpoint
CREATE UNIQUE INDEX "brand_ledger_return_uq" ON "brand_ledger_entries" ("settlement_id") WHERE "kind" = 'RETURN';--> statement-breakpoint
-- The release row learns what it could not say before: the VAT that was charged on this payment, the VAT
-- earned on the money that was actually settled, and what the two leave to give back.
ALTER TABLE "campaign_releases" ADD COLUMN IF NOT EXISTS "vat_rate_bp" integer;--> statement-breakpoint
ALTER TABLE "campaign_releases" ADD COLUMN IF NOT EXISTS "vat_paid" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "campaign_releases" ADD COLUMN IF NOT EXISTS "vat_on_settled" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "campaign_releases" ADD COLUMN IF NOT EXISTS "vat_difference" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
-- What a voided settlement on this campaign had already returned before it closed, so the release can net
-- it out instead of handing the same money back a second time.
ALTER TABLE "campaign_releases" ADD COLUMN IF NOT EXISTS "returned" integer DEFAULT 0 NOT NULL;
