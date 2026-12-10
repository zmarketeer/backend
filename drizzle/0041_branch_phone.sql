-- How to reach a branch, as the brand writes it.
--
-- Nullable because the column arrives after the rows: a branch with no phone says so rather than
-- carrying a placeholder number nobody answers. Free text, because a phone is written the way its
-- country writes it and the platform has no reason to rewrite a number a customer will dial.
ALTER TABLE "branches" ADD COLUMN IF NOT EXISTS "phone" text;
