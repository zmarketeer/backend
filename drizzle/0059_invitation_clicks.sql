-- How many times one invitation's tracking link was opened.
--
-- The track handler has always counted clicks, but only into campaign_daily_metrics: a campaign total
-- per day, with no way to say whose link was opened. The design draws the number beside the code on the
-- influencer's invitation and beside her name in the brand's report, so it has to be stored per
-- invitation. No history table: the number is a count, and nothing asks when each click happened.
ALTER TABLE "invitations" ADD COLUMN IF NOT EXISTS "clicks" integer DEFAULT 0 NOT NULL;
