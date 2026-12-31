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
-- The mapping is the seed's own, role for role (`DEMO_PERMISSIONS` in `src/db/seed-data.ts`), so a demo account and
-- a real account holding the same role are granted the same thing. A narrower default for production would be a
-- second policy that the seed and this migration disagree about on the deploy that turns the gate on, which is not a
-- difference anybody could see from either file alone. There is one list per role, and
-- `test/role-default-grants-migration.spec.ts` reads these arrays back and fails if they drift from the seed.
--
--   ORG_OWNER         the nine brand-facing codes: dashboard.view, campaigns.view, campaigns.manage, branches.view,
--                     branches.manage, checkin.record, team.manage, billing.view, billing.manage
--   BRAND_MANAGER     the same nine (both roles reach the same screens; the owner-only routes are role-guarded and
--                     no code expresses them)
--   MARKETING_MANAGER dashboard.view, campaigns.view, campaigns.manage, branches.view
--                                                                             (4 - she picks the branch she authors on)
--   FINANCE_MANAGER   dashboard.view, campaigns.view, billing.view, billing.manage
--                                                                             (4 - she reads the campaigns she funds)
--   BRANCH_STAFF      dashboard.view, campaigns.view, branches.view, checkin.record
--                                                                             (4 - the BRANCH-scoped set, the
--                                                                             same four 0134 wrote)
--
-- `billing.manage` and `checkin.record` were missing from the owner list in this file's first draft. A real owner
-- would have opened a campaign and found no way to pay, and no way to record a visit, with nothing on the screen
-- saying why. Both codes are in the seed, so both are here.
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

  -- `role::text`, not `role`, for the same reason the count above casts: a role value added by a migration in the
  -- same transaction is not yet usable as an enum literal, and PostgreSQL refuses the whole statement with 55P04
  -- ("New enum values must be committed before they can be used"). Comparing as text needs no such cast.
  UPDATE users SET permissions = ARRAY['dashboard.view','campaigns.view','campaigns.manage','branches.view','branches.manage','checkin.record','team.manage','billing.view','billing.manage']::text[]
  WHERE role::text IN ('ORG_OWNER', 'BRAND_MANAGER')
    AND COALESCE(cardinality(permissions), 0) = 0 AND permissions_set_at IS NULL;

  UPDATE users SET permissions = ARRAY['dashboard.view','campaigns.view','campaigns.manage','branches.view']::text[]
  WHERE role::text = 'MARKETING_MANAGER'
    AND COALESCE(cardinality(permissions), 0) = 0 AND permissions_set_at IS NULL;

  UPDATE users SET permissions = ARRAY['dashboard.view','campaigns.view','billing.view','billing.manage']::text[]
  WHERE role::text = 'FINANCE_MANAGER'
    AND COALESCE(cardinality(permissions), 0) = 0 AND permissions_set_at IS NULL;

  UPDATE users SET permissions = ARRAY['dashboard.view','campaigns.view','branches.view','checkin.record']::text[]
  WHERE role::text = 'BRANCH_STAFF'
    AND COALESCE(cardinality(permissions), 0) = 0 AND permissions_set_at IS NULL;
END $$;
