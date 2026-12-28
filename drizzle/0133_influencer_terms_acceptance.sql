-- The terms she agreed to, as a fact about her account rather than a claim about it.
--
-- The app has drawn the consent box since 26 December and refuses to submit until it is ticked, and its payload
-- carries the moment she ticked it. Nothing on this side stored it, so every account created before today has
-- nothing that proves anybody read the terms, and the only `agreedAt` in the schema belongs to settlements.
--
-- Nullable on purpose, and not backfilled: the acceptance of an account created without one is unknown, and
-- writing a date nobody gave is the same class of mistake as a forged acceptance - it would be the row a dispute
-- reads as evidence. A null says "we did not record this", which is the truth about those rows.
--
-- The version sits beside the time because the time alone cannot say which text was accepted. It is read from the
-- published terms page at the moment of signup, and it stays with the account when the page is edited afterwards:
-- what she agreed to is the text that was published then, not whatever the site says today.
ALTER TABLE "influencers" ADD COLUMN IF NOT EXISTS "terms_accepted_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "influencers" ADD COLUMN IF NOT EXISTS "terms_version" text;
--> statement-breakpoint
-- When this server received the claim, as its own clock read it. The client's `terms_accepted_at` is what her
-- device said when she ticked the box, and a device clock can be wrong by years in either direction; a request
-- can also be made by hand. Keeping both means the record says what was claimed and when it arrived, and a
-- dispute reads the pair instead of one number that could have been invented by the person it protects.
ALTER TABLE "influencers" ADD COLUMN IF NOT EXISTS "terms_received_at" timestamp with time zone;
