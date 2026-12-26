-- The two roles the frame draws and the product did not have.
--
-- `user_role` is one enum shared by users, brand members and team invites, so the values are added here once
-- and every table that carries a role can hold them. The routes decide what each role may reach - see the
-- MARKETING_ROLES and FINANCE_ROLES sets beside BrandWorkspaceGuard - and both start from least privilege.
--
-- ALTER TYPE ... ADD VALUE is allowed inside a transaction on PostgreSQL 12 and later as long as the new value
-- is not used in the same transaction, which it is not here. IF NOT EXISTS makes the statement safe to re-run.
DO $$
BEGIN
  IF to_regtype('public.user_role') IS NOT NULL THEN
    ALTER TYPE "user_role" ADD VALUE IF NOT EXISTS 'MARKETING_MANAGER';
    ALTER TYPE "user_role" ADD VALUE IF NOT EXISTS 'FINANCE_MANAGER';
  END IF;
END $$;
