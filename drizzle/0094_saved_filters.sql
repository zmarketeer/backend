-- A filter a brand saved, so the same list is one press away tomorrow.
--
-- The row stores the discovery address the screen rebuilds, as a flat string map, rather than a compiled
-- filter tree: the API does not interpret a saved filter, it keeps what the brand chose. A tree would make
-- the API the owner of the screen's vocabulary, and the two would drift the first time a filter is renamed.
--
-- One DO block because the test database runs a migration file as a single statement, and this is two.
DO $$
BEGIN
  IF to_regclass('public.saved_filters') IS NULL THEN
    CREATE TABLE "saved_filters" (
      "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      "brand_id" uuid NOT NULL REFERENCES "brands"("id") ON DELETE CASCADE,
      "name" text NOT NULL,
      "name_key" text NOT NULL,
      "params" jsonb NOT NULL,
      "created_by" uuid REFERENCES "users"("id"),
      "created_at" timestamp with time zone NOT NULL DEFAULT now(),
      "updated_at" timestamp with time zone NOT NULL DEFAULT now()
    );
  END IF;

  -- Two saved filters that read the same to a person cannot both exist inside one brand.
  CREATE UNIQUE INDEX IF NOT EXISTS "saved_filters_brand_name_key" ON "saved_filters" ("brand_id", "name_key");
END $$;
