-- Six foreign keys that no index covers, chosen from the 59 uncovered FKs because these are the ones on a
-- read path that exists: token refresh, the invitation list, the coverage list, the brand settlement list
-- and the conversation list. The rest sit on tables of a few dozen rows, where an index would cost more to
-- write than it saves to read.
--
-- Plain CREATE INDEX, not CONCURRENTLY: src/db/migrate.ts runs the drizzle migrator, which wraps each file
-- in a transaction, and CREATE INDEX CONCURRENTLY cannot run inside one. The largest table here is
-- refresh_tokens at 1,073 rows, so the write lock is momentary.
--
-- The ANALYZE at the end is not decoration: no table in production has ever been analysed -
-- pg_stat_user_tables.last_analyze is NULL for all 79 and n_live_tup reads 0 for tables that plainly have
-- rows - so the planner has been choosing plans with no row estimates. It is safe while serving.
--
-- Guarded like every migration since 0074, and written as one statement because the runner sends the file
-- as a single query.

DO $$
BEGIN
  IF to_regclass('public.refresh_tokens') IS NOT NULL THEN
    CREATE INDEX IF NOT EXISTS "refresh_tokens_user_idx" ON "refresh_tokens" ("user_id");
  END IF;

  IF to_regclass('public.invitations') IS NOT NULL THEN
    CREATE INDEX IF NOT EXISTS "invitations_influencer_idx" ON "invitations" ("influencer_id");
    CREATE INDEX IF NOT EXISTS "invitations_branch_idx" ON "invitations" ("branch_id");
  END IF;

  IF to_regclass('public.coverages') IS NOT NULL THEN
    CREATE INDEX IF NOT EXISTS "coverages_invitation_idx" ON "coverages" ("invitation_id");
  END IF;

  IF to_regclass('public.settlements') IS NOT NULL THEN
    CREATE INDEX IF NOT EXISTS "settlements_brand_idx" ON "settlements" ("brand_id");
  END IF;

  IF to_regclass('public.messages') IS NOT NULL THEN
    CREATE INDEX IF NOT EXISTS "messages_sender_user_idx" ON "messages" ("sender_user_id");
  END IF;

  EXECUTE 'ANALYZE';
END $$;
