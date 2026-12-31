-- The demo accounts get the grants their role implies, once.
--
-- The seed writes grants at creation and the deploy never seeds, so on the database that is actually running no
-- existing account has one. Paired with the portal reading an empty array as "no grants" from the same deploy, that
-- would show owner1, staff1 and the platform admin the account screen and nothing else - the failure that ships green.
--
-- **Keyed on the seed accounts' email addresses, not on role.** `PUT /v1/admin/users/:id/permissions` accepts an
-- empty list, so an account revoked to nothing and an account never granted anything are the same row:
-- `cardinality(permissions) = 0`. A role-keyed backfill would hand a revoked account its full role set back in the
-- same deploy that starts enforcing grants - it would silently undo a revocation, which is worse than the lock-out it
-- was written to fix because a lock-out is loud. So this repairs the demo accounts and touches nobody else: these
-- addresses are the ones the seed creates, and nothing has ever granted them anything, so none of them can have been
-- revoked.
--
-- The empty-array condition stays as well, so the two conditions have to agree before a row is written.
--
-- The mapping is the seed's own:
--   owners                the nine brand-facing codes
--   staff1..staff3        the four BRANCH-scoped codes
--   admin@zmarketeer.com  the two conversation codes, which are the platform's own WhatsApp line and the only account
--                         they belong on
--
-- marketing1@zmarketeer.com and finance1@zmarketeer.com are deliberately not listed: they do not exist until #687's
-- fixture runs, and that fixture is where their grants belong.
--
-- `conversations.read` / `conversations.write` never reach a brand role here, by construction: no brand address is in
-- the list that receives them.
--
-- Separating "never granted" from "deliberately revoked" needs a second state on the column, which is a schema change
-- this deploy should not carry. It is carded separately.
DO $$
BEGIN
  IF to_regclass('public.users') IS NULL THEN
    RAISE NOTICE 'users is absent, so the grants are not backfilled here';
  ELSE
    UPDATE users SET permissions = ARRAY[
      'dashboard.view', 'campaigns.view', 'campaigns.manage', 'branches.view', 'branches.manage',
      'team.manage', 'billing.view', 'billing.manage', 'checkin.record'
    ]
    WHERE lower(email) IN ('owner1@zmarketeer.com', 'owner2@zmarketeer.com', 'owner3@zmarketeer.com')
      AND cardinality(permissions) = 0;

    UPDATE users SET permissions = ARRAY['dashboard.view', 'campaigns.view', 'branches.view', 'checkin.record']
    WHERE lower(email) IN ('staff1@zmarketeer.com', 'staff2@zmarketeer.com', 'staff3@zmarketeer.com')
      AND cardinality(permissions) = 0;

    UPDATE users SET permissions = ARRAY['conversations.read', 'conversations.write']
    WHERE lower(email) = 'admin@zmarketeer.com'
      AND cardinality(permissions) = 0;
  END IF;
END $$;
