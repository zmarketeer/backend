-- A campaign's code is a string somebody can say out loud: CMP-1001, not eight characters of a uuid.
--
-- It was derived from the id, and a derivation is a code that changes whenever the derivation does: the characters a
-- brand read off a card are only stable while the shortening rule is. A code exists so it can be quoted on a call and
-- pasted into a message, so it is written once, stored, and never recomputed from anything.
--
-- The sequence is the counter behind it; the unique constraint is the collision answer, which is what a constraint is
-- for. `#` is not stored: like hashtags and mentions, the sigil is how the screen draws it.
--
-- Production's schema does not have to match the journal (0074 stopped a container by altering a table that was not
-- there), so the table is checked before it is altered.
DO $$
BEGIN
  IF to_regclass('public.campaigns') IS NULL THEN
    RAISE NOTICE 'campaigns is absent, so the campaign code is not added here';
  ELSE
    CREATE SEQUENCE IF NOT EXISTS campaign_code_seq START WITH 1001;
    ALTER TABLE "campaigns" ADD COLUMN IF NOT EXISTS "code" text;
    -- The number follows the calendar: a campaign created earlier gets a lower number, because a short number people
    -- quote to each other is only useful if 1001 came before 1002. Two rows written in the same second tie on
    -- `created_at`, and the id breaks the tie, so the order is decided here rather than left to the planner.
    WITH ordered AS (
      SELECT id, row_number() OVER (ORDER BY created_at, id) AS n
      FROM campaigns WHERE code IS NULL
    )
    UPDATE campaigns c SET code = 'CMP-' || (1000 + ordered.n) FROM ordered WHERE c.id = ordered.id;
    -- The counter continues past the highest number handed out above, so the next campaign written gets the next
    -- number instead of colliding with a backfilled one.
    PERFORM setval(
      'campaign_code_seq',
      coalesce((select max(substring(code from 5)::int) from campaigns where code ~ '^CMP-[0-9]+$'), 1000) + 1,
      false
    );
    ALTER TABLE "campaigns" ALTER COLUMN "code" SET DEFAULT ('CMP-' || nextval('campaign_code_seq'));
    ALTER TABLE "campaigns" ALTER COLUMN "code" SET NOT NULL;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'campaigns_code_unique') THEN
      ALTER TABLE "campaigns" ADD CONSTRAINT "campaigns_code_unique" UNIQUE ("code");
    END IF;
  END IF;
END $$;
