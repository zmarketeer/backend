-- Eight columns that no reader and no writer reaches, and that carry no data. This ships one deploy AFTER
-- the build that stopped declaring them in src/db/schema/core.ts (#599), because during a swap the old
-- container still selects every column it declares: dropping these in the same deploy would fail the build
-- that is still serving, which is what test/migration-safety.spec.ts exists to prevent.
--
-- Established by scanning every live column name and every Drizzle property name across backend,
-- client-portal, admin and influencer-app (1,845 files), excluding src/db/schema and drizzle, so a column
-- touched only by a migration counts as dead and one read by a raw SQL string does not. Cross-checked
-- against the database: no view, no generated column, no trigger and no partial-index predicate mentions
-- any of them, and the database holds no views and no generated columns at all.
--
-- Row counts are from production on 2026-12-25. The largest affected table is withdrawal_method_fees with
-- 6 rows, so these are metadata-only drops: no rewrite, no lock worth measuring.
--
-- Guarded like every migration since 0074, and written as one statement because the runner sends the file
-- as a single query.

DO $$
BEGIN
  IF to_regclass('public.brands') IS NOT NULL THEN
    ALTER TABLE "brands" DROP COLUMN IF EXISTS "logo_url"; -- 0 of 5 rows non-null
  END IF;

  IF to_regclass('public.brand_member_events') IS NOT NULL THEN
    ALTER TABLE "brand_member_events" DROP COLUMN IF EXISTS "from_role"; -- table has 0 rows
    ALTER TABLE "brand_member_events" DROP COLUMN IF EXISTS "to_role"; -- table has 0 rows
    ALTER TABLE "brand_member_events" DROP COLUMN IF EXISTS "from_branch_ids"; -- table has 0 rows
    ALTER TABLE "brand_member_events" DROP COLUMN IF EXISTS "to_branch_ids"; -- table has 0 rows
  END IF;

  IF to_regclass('public.saved_filters') IS NOT NULL THEN
    ALTER TABLE "saved_filters" DROP COLUMN IF EXISTS "created_by"; -- table has 0 rows
  END IF;

  IF to_regclass('public.settlement_statements') IS NOT NULL THEN
    ALTER TABLE "settlement_statements" DROP COLUMN IF EXISTS "frozen_at"; -- table has 0 rows
  END IF;

  IF to_regclass('public.withdrawal_method_fees') IS NOT NULL THEN
    ALTER TABLE "withdrawal_method_fees" DROP COLUMN IF EXISTS "updated_by_user_id"; -- 0 of 6 rows non-null
  END IF;
END $$;
