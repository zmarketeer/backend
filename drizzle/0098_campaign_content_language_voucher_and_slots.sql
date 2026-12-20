-- Four fields the portal lane is building against: the content language, the review flag, the voucher
-- compensation type with its three terms, and the hours a campaign can be worked at each branch.
--
-- Two of these change what already exists, so both are said out loud rather than left as silent defaults:
--
--   * content_language is NULLABLE with no default. Every campaign that exists before this migration has no
--     language recorded, and NULL says exactly that. Defaulting it to AR would invent an instruction to
--     influencers that nobody gave, on every campaign already running.
--   * requires_content_review is NOT NULL DEFAULT false, so existing campaigns do not start waiting for a
--     review nobody has built. Nothing reads the flag yet; the portal stores it and the gate comes later.
--
-- VOUCHER is a third value on the compensation enum. It pays in kind exactly as GIFT does - the influencer's
-- offer stays null and the platform charges its fixed fee per participant - so it shares the gift-only money
-- path rather than growing a second one. The value is added here; no row uses it in this migration, which is
-- what lets it run inside the migrator's transaction.
--
-- Guarded like every migration since 0074: production's schema does not have to match the journal.

DO $$
BEGIN
  IF to_regclass('public.campaigns') IS NULL THEN
    RAISE NOTICE 'campaigns is absent, so the four campaign fields are not added here';
    RETURN;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid WHERE t.typname = 'campaign_compensation' AND e.enumlabel = 'VOUCHER') THEN
    ALTER TYPE campaign_compensation ADD VALUE 'VOUCHER';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'campaign_content_language') THEN
    CREATE TYPE campaign_content_language AS ENUM ('AR', 'AR_EN', 'EN');
  END IF;

  ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS content_language campaign_content_language;
  ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS requires_content_review boolean NOT NULL DEFAULT false;
  ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS voucher_name text;
  ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS voucher_description text;
  ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS voucher_value integer;

  IF to_regclass('public.campaign_branch_slots') IS NULL THEN
    CREATE TABLE campaign_branch_slots (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      campaign_id uuid NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
      branch_id uuid NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
      -- 0 is Sunday, the way the branch's own opening hours are read.
      weekday integer NOT NULL,
      starts_at time NOT NULL,
      ends_at time NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT campaign_branch_slots_weekday_check CHECK (weekday BETWEEN 0 AND 6),
      CONSTRAINT campaign_branch_slots_window_check CHECK (ends_at > starts_at)
    );
    CREATE INDEX campaign_branch_slots_campaign_idx ON campaign_branch_slots (campaign_id);
    CREATE UNIQUE INDEX campaign_branch_slots_window_uq ON campaign_branch_slots (campaign_id, branch_id, weekday, starts_at, ends_at);
    RAISE NOTICE 'campaign_branch_slots created: windows are per branch, and a branch with none has none';
  END IF;
END $$;
