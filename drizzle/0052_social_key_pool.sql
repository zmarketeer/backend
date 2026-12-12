-- The pool of provider keys the scrapers run on, and what each has spent.
--
-- The platform APIs are read with the influencer's own grant. The platforms that publish no such API
-- are read through a paid scraping provider, which meters a key by the hour and by the month. One key
-- is one plan, so the pool's job is to keep every key inside its own two ceilings and to rest a key
-- the provider has just refused, instead of spending a whole month's allowance in an afternoon.
--
-- Usage is a row per key per window rather than a counter on the key, so a window rolls over by
-- nobody writing to it: a new hour is a new row, and the old one is history until it is pruned.
CREATE TABLE IF NOT EXISTS "social_key_usage" (
	"key_id" text NOT NULL,
	"window" text NOT NULL,
	"window_start" timestamp with time zone NOT NULL,
	"used" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "social_key_usage_window_ck" CHECK ("window" in ('hour', 'month')),
	CONSTRAINT "social_key_usage_used_ck" CHECK ("used" >= 0),
	CONSTRAINT "social_key_usage_key_id_window_window_start_pk" PRIMARY KEY("key_id","window","window_start")
);
--> statement-breakpoint
-- A key the provider answered 429 for, and the moment it may be used again. A key absent from this
-- table is not resting.
CREATE TABLE IF NOT EXISTS "social_key_cooldowns" (
	"key_id" text PRIMARY KEY NOT NULL,
	"until" timestamp with time zone NOT NULL,
	"reason" text,
	"set_at" timestamp with time zone DEFAULT now() NOT NULL
);
