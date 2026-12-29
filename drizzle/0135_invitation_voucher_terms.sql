-- The voucher she was offered, copied onto the invitation that offered it.
--
-- Deliverables are copied here because they are what she agreed to do. A voucher's terms are the other half of the
-- same agreement: what she agreed to receive. Read live from the campaign, a brand that rewrites the name or the
-- value after she accepts changes the terms of an accepted invitation and leaves nothing recording what she saw.
--
-- Nullable, and there is nothing to backfill: the invitation read refused VOUCHER at its boundary until now, so no
-- voucher invitation exists. A null on a voucher campaign means the brand never set the terms, which is what the
-- invitation then answers with - null, never an empty object.
ALTER TABLE "invitations" ADD COLUMN "voucher_name" text;--> statement-breakpoint
ALTER TABLE "invitations" ADD COLUMN "voucher_description" text;--> statement-breakpoint
ALTER TABLE "invitations" ADD COLUMN "voucher_value" integer;
