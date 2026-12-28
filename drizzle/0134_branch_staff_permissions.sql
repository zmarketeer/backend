-- Branch staff hold the doors they were always supposed to hold.
--
-- Measured on the live portal: a branch-staff account carries `users.permissions = '{}'`, because only platform
-- admins were ever given codes. So a staff member who can reach the portal at all sees a two-entry rail and every
-- screen behind it answers 403 - the role says she is on the branch side, and nothing says what she may do there.
--
-- The four codes are exactly the BRANCH-scoped ones in `src/common/permissions.ts`: dashboard.view, campaigns.view,
-- branches.view, checkin.record. Nothing BRAND-scoped is granted here - those reach the whole brand rather than the
-- branch the person was hired for - and no other role is touched.
--
-- Only rows that hold NOTHING are filled. An account somebody has already granted codes to is left exactly as it
-- is, because a migration that overwrites a hand-made grant is a migration that undoes a decision.
UPDATE "users"
SET "permissions" = ARRAY['dashboard.view', 'campaigns.view', 'branches.view', 'checkin.record']::text[]
WHERE "role" = 'BRANCH_STAFF'
  AND COALESCE(cardinality("permissions"), 0) = 0;
