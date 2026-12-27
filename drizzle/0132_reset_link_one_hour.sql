-- The password reset link lives one hour, and the stored setting says so.
--
-- The platform's rule is an hour: the auth service refuses to go past it whatever is saved here, so this row is
-- the figure the mail and the page quote rather than the thing that decides the life. It is rewritten to the rule
-- because a stored 30 would make the product promise thirty minutes in the mail while the console showed an hour,
-- and a stored 1440 would be a link that outlives the promise it prints. Narrow on purpose: only this one field of
-- this one key moves, and every other value in the row is left exactly as it is.
UPDATE "platform_settings"
SET "value" = jsonb_set("value", '{passwordResetMinutes}', '60')
WHERE "key" = 'auth'
  AND "value" ? 'passwordResetMinutes'
  AND ("value" ->> 'passwordResetMinutes')::int <> 60;
