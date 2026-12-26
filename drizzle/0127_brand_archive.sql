-- Archiving a brand instead of deleting it.
--
-- Null means the brand is live. A timestamp means it left the workspace: it stops being offered in the
-- switcher, every brand-scoped request for it is refused, and nothing behind it is touched - campaigns,
-- invitations, settlements and wallet rows all stay exactly where they are. Deleting the row would cascade
-- that history away and orphan the money, which is why this column exists and no delete route does.
--
-- Additive, so the container still serving during the swap keeps working: it selects the columns it declares
-- and never this one.
DO $$
BEGIN
  IF to_regclass('public.brands') IS NOT NULL THEN
    ALTER TABLE "brands" ADD COLUMN IF NOT EXISTS "archived_at" timestamptz;
  END IF;
END $$;
