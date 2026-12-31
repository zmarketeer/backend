-- Two demo logins with a brand-level role each, so a permission change can be checked as a marketing manager and
-- as a finance manager without an invitation round trip. The branch staff fixture has already been needed twice
-- for that reason.
--
-- This is a fixture, not a migration, and it is deliberately NOT in the deploy's migrate step. The data guard below
-- ("only where owner1 exists") was the first draft's guard, and it is the wrong test: production carries the demo
-- owner, so a migration guarded that way creates two live accounts with the seed password on the next deploy.
-- The gate is the environment instead - `scripts/demo-permission-logins.ts` refuses to run with NODE_ENV=production
-- and needs DEMO_FIXTURE_LOGINS=yes, so no deploy creates an account anywhere.
--
-- The password is copied from the demo owner's own row rather than written here: this repository holds no
-- password, and every demo login answers to `SEED_DEMO_PASSWORD`. A database without the demo data - every test
-- database, and any environment nobody seeded - inserts nothing and is unaffected.
INSERT INTO "users" ("email", "password_hash", "full_name", "role")
SELECT 'marketing1@zmarketeer.com', owner."password_hash", 'Demo Marketing Manager', 'MARKETING_MANAGER'::"user_role"
FROM "users" owner
WHERE lower(owner."email") = 'owner1@zmarketeer.com'
  AND NOT EXISTS (SELECT 1 FROM "users" existing WHERE lower(existing."email") = 'marketing1@zmarketeer.com');--> statement-breakpoint

INSERT INTO "brand_members" ("user_id", "brand_id", "role")
SELECT demo."id", owner_member."brand_id", 'MARKETING_MANAGER'::"user_role"
FROM "users" demo
JOIN "users" owner ON lower(owner."email") = 'owner1@zmarketeer.com'
JOIN "brand_members" owner_member ON owner_member."user_id" = owner."id"
WHERE lower(demo."email") = 'marketing1@zmarketeer.com'
ON CONFLICT ("user_id", "brand_id") DO NOTHING;--> statement-breakpoint

INSERT INTO "users" ("email", "password_hash", "full_name", "role")
SELECT 'finance1@zmarketeer.com', owner."password_hash", 'Demo Finance Manager', 'FINANCE_MANAGER'::"user_role"
FROM "users" owner
WHERE lower(owner."email") = 'owner1@zmarketeer.com'
  AND NOT EXISTS (SELECT 1 FROM "users" existing WHERE lower(existing."email") = 'finance1@zmarketeer.com');--> statement-breakpoint

INSERT INTO "brand_members" ("user_id", "brand_id", "role")
SELECT demo."id", owner_member."brand_id", 'FINANCE_MANAGER'::"user_role"
FROM "users" demo
JOIN "users" owner ON lower(owner."email") = 'owner1@zmarketeer.com'
JOIN "brand_members" owner_member ON owner_member."user_id" = owner."id"
WHERE lower(demo."email") = 'finance1@zmarketeer.com'
ON CONFLICT ("user_id", "brand_id") DO NOTHING;
