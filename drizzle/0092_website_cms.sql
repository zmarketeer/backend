-- Website CMS tables: page drafts/published documents, header/footer menus, contact channels, and site settings.
-- Guarded and idempotent so repeated runs on an already-migrated database succeed without error.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'cms_menu_key') THEN
    CREATE TYPE "cms_menu_key" AS ENUM ('HEADER', 'FOOTER_PLATFORM', 'FOOTER_LEGAL');
  END IF;
END $$;
--> statement-breakpoint
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'cms_badge_variant') THEN
    CREATE TYPE "cms_badge_variant" AS ENUM ('PRIMARY', 'TINTED', 'MONO');
  END IF;
END $$;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "cms_pages" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "page_key" text NOT NULL,
  "locale" text NOT NULL,
  "draft" jsonb NOT NULL,
  "published" jsonb,
  "draft_updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  "draft_updated_by" uuid REFERENCES "users"("id") ON DELETE SET NULL,
  "published_at" timestamp with time zone,
  "published_by" uuid REFERENCES "users"("id") ON DELETE SET NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "cms_pages_page_locale_uq" ON "cms_pages" ("page_key", "locale");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "cms_menu_items" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "menu" "cms_menu_key" NOT NULL,
  "label_ar" text NOT NULL,
  "label_en" text NOT NULL,
  "route_key" text,
  "href" text,
  "sort_order" integer NOT NULL,
  "enabled" boolean DEFAULT true NOT NULL,
  CONSTRAINT "cms_menu_items_target_ck" CHECK (("route_key" IS NULL) <> ("href" IS NULL))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "cms_menu_items_menu_order_idx" ON "cms_menu_items" ("menu", "sort_order");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "cms_contact_channels" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "label_ar" text NOT NULL,
  "label_en" text NOT NULL,
  "value_ar" text NOT NULL,
  "value_en" text NOT NULL,
  "href" text,
  "badge_ar" text NOT NULL,
  "badge_en" text NOT NULL,
  "badge_variant" "cms_badge_variant" NOT NULL,
  "sort_order" integer NOT NULL,
  "enabled" boolean DEFAULT true NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "cms_contact_channels_order_idx" ON "cms_contact_channels" ("sort_order");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "cms_site_settings" (
  "id" smallint PRIMARY KEY DEFAULT 1 NOT NULL,
  "tagline_ar" text NOT NULL,
  "tagline_en" text NOT NULL,
  "contact_email" text NOT NULL,
  "address_ar" text NOT NULL,
  "address_en" text NOT NULL,
  "copyright_ar" text NOT NULL,
  "copyright_en" text NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_by" uuid REFERENCES "users"("id") ON DELETE SET NULL,
  CONSTRAINT "cms_site_settings_singleton_ck" CHECK ("id" = 1)
);
