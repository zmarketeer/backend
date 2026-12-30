-- Every real brand-side account gets the codes its role needs, once.
--
-- The 0141 backfill keyed on the seed accounts' email addresses, because granting by role would have handed a
-- revoked account its codes back. Measured on production that guard is also why the deploy would have failed
-- safely and uselessly: there is no @zmarketeer.com account in production at all, so 0141 touches zero rows, and
-- four ORG_OWNER accounts holding no codes would have met the portal's fail-closed rail with one screen out of ten.
--
-- This one keys on **role**, which is only safe because 0142 added `permissions_set_at`: an empty array with a
-- null stamp means nobody has ever decided, and an empty array with a stamp means somebody revoked everything on
-- purpose. Only the first kind is filled here. That is the difference 0141 could not make and had to work around.
--
-- The mapping, and every code in it is deliberate:
--
--   ORG_OWNER         dashboard.view, campaigns.view, campaigns.manage, branches.view,
--                     branches.manage, billing.view, team.manage            (7 - the portal rail's own codes)
--   BRAND_MANAGER     the same seven                                          (same two role sets in the guards)
--   MARKETING_MANAGER dashboard.view, campaigns.view, campaigns.manage        (3 - the marketing side)
--   FINANCE_MANAGER   dashboard.view, billing.view, billing.manage            (3 - the money side)
--   BRANCH_STAFF      dashboard.view, campaigns.view, branches.view, checkin.record
--                                                                             (4 - the BRANCH-scoped set, the
--                                                                             same four 0134 wrote)
--
-- Left alone on purpose: PLATFORM_ADMIN (an operator's codes are granted per person, and `conversations.*` is never
-- a default), INFLUENCER (the portal is not their product), and any role this file has not heard of - which is
-- noticed and logged below rather than guessed at.
--
-- No-op on a database with no brand-side accounts, and no-op on a second run: the guard is on the row, not on the
-- fact that this statement has not run before.
DO $$
DECLARE
  unknown_roles int;
BEGIN
  IF to_regclass('public.users') IS NULL THEN
    RAISE NOTICE 'role default grants: no users table, nothing to fill';
    RETURN;
  END IF;
  -- 0142 adds this column in the entry before this one. If it is missing the journal order has been broken, and
  -- granting without it would be granting to revoked accounts: refuse loudly rather than fill.
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'users' AND column_name = 'permissions_set_at'
  ) THEN
    RAISE EXCEPTION 'role default grants: permissions_set_at is missing, so a revocation cannot be told from a blank - refusing to grant';
  END IF;

  -- A role this file does not know about is never given a default. Counted and logged so the next reader sees it.
  SELECT count(*) INTO unknown_roles
  FROM users
  WHERE role::text NOT IN ('ORG_OWNER', 'BRAND_MANAGER', 'MARKETING_MANAGER', 'FINANCE_MANAGER', 'BRANCH_STAFF', 'PLATFORM_ADMIN', 'INFLUENCER');
  IF unknown_roles > 0 THEN
    RAISE NOTICE 'role default grants: % account(s) hold a role this migration does not map, left untouched', unknown_roles;
  END IF;

  UPDATE users SET permissions = ARRAY['dashboard.view','campaigns.view','campaigns.manage','branches.view','branches.manage','billing.view','team.manage']::text[]
  WHERE role IN ('ORG_OWNER', 'BRAND_MANAGER')
    AND COALESCE(cardinality(permissions), 0) = 0 AND permissions_set_at IS NULL;

  UPDATE users SET permissions = ARRAY['dashboard.view','campaigns.view','campaigns.manage']::text[]
  WHERE role = 'MARKETING_MANAGER'
    AND COALESCE(cardinality(permissions), 0) = 0 AND permissions_set_at IS NULL;

  UPDATE users SET permissions = ARRAY['dashboard.view','billing.view','billing.manage']::text[]
  WHERE role = 'FINANCE_MANAGER'
    AND COALESCE(cardinality(permissions), 0) = 0 AND permissions_set_at IS NULL;

  UPDATE users SET permissions = ARRAY['dashboard.view','campaigns.view','branches.view','checkin.record']::text[]
  WHERE role = 'BRANCH_STAFF'
    AND COALESCE(cardinality(permissions), 0) = 0 AND permissions_set_at IS NULL;
END $$;
