-- The categories the platform offers, with a title in each language.
--
-- These were a TypeScript constant: ten codes with an Arabic label, no English, and no way to add one without a
-- deploy. The code stays the stored value, so nothing that already points at a category changes.
--
-- The seed here is the whole point of the migration: it inserts today's ten categories in both languages and does
-- nothing to a row that already exists. `on conflict do nothing` is what makes a corrected title survive a later
-- deploy - an update here would put the title back every time the migration ran on a new database.
--
-- Guarded like every migration since 0074: production's schema does not have to match the journal.
DO $$
BEGIN
  IF to_regclass('public.categories') IS NULL THEN
    CREATE TABLE "categories" (
      "code" text PRIMARY KEY NOT NULL,
      "title_ar" text NOT NULL,
      "title_en" text NOT NULL,
      "parent_code" text,
      "sort_order" integer DEFAULT 0 NOT NULL,
      "is_active" boolean DEFAULT true NOT NULL,
      "created_at" timestamp with time zone DEFAULT now() NOT NULL,
      "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
      CONSTRAINT "categories_parent_code_categories_code_fk" FOREIGN KEY ("parent_code") REFERENCES "categories"("code") ON DELETE restrict
    );
    CREATE INDEX "categories_parent_idx" ON "categories" ("parent_code");
  END IF;
END $$;
--> statement-breakpoint
INSERT INTO "categories" ("code", "title_ar", "title_en", "sort_order") VALUES
  ('FASHION', 'أزياء', 'Fashion', 10),
  ('BEAUTY', 'جمال', 'Beauty', 20),
  ('FOOD', 'طعام', 'Food', 30),
  ('TRAVEL', 'سفر', 'Travel', 40),
  ('TECH', 'تقنية', 'Technology', 50),
  ('FITNESS', 'لياقة', 'Fitness', 60),
  ('PARENTING', 'أمومة وأبوة', 'Parenting', 70),
  ('AUTOMOTIVE', 'سيارات', 'Automotive', 80),
  ('HOME', 'منزل', 'Home', 90),
  ('ENTERTAINMENT', 'ترفيه', 'Entertainment', 100)
ON CONFLICT ("code") DO NOTHING;
