-- A licence is a document, not only a number.
--
-- The number alone cannot be checked by anyone: the issuer says who to check it with, the expiry says whether
-- it is still one, and the document is the thing itself, held as a key into the private store the same way the
-- profile photo is. All three nullable: a profile with no licence carries none of them, and an old row that
-- carried a number keeps it.
ALTER TABLE "influencers" ADD COLUMN IF NOT EXISTS "license_issuer" text;
--> statement-breakpoint
ALTER TABLE "influencers" ADD COLUMN IF NOT EXISTS "license_expires_on" date;
--> statement-breakpoint
ALTER TABLE "influencers" ADD COLUMN IF NOT EXISTS "license_document_key" text;
