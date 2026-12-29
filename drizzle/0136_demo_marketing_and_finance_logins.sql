-- Two demo logins with a brand-level role each, so a permission change can be checked as a marketing manager
-- and as a finance manager without an invitation round trip. The branch staff fixture has already been needed
-- twice for that reason.
--
-- The password is copied from the demo owner's own row rather than written here: this repository holds no
-- password, and every demo login answers to `SEED_DEMO_PASSWORD`. A database without the demo data - every
-- test database, and any environment nobody seeded - inserts nothing and is unaffected.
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
