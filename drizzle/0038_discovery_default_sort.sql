-- The discovery order lost a word. `CREDIBILITY` was the default order while a credibility score
-- existed; 0037 retired the score, and the same order now answers to `RECOMMENDED`. The schema no
-- longer accepts the old code, and a stored value the schema rejects took the whole settings response
-- down with it: `SettingsService.all()` parses every row and one failure rejects them all.
--
-- The rewrite is narrow on purpose. Only the retired word is replaced; any other value is left exactly
-- as it is, so a setting someone set by hand is never quietly overwritten with a guess.
UPDATE "platform_settings"
SET "value" = jsonb_set("value", '{defaultSort}', '"RECOMMENDED"')
WHERE "key" = 'discovery'
  AND "value" ->> 'defaultSort' = 'CREDIBILITY';
