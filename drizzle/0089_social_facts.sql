-- Facts learned about an account, keyed by capability rather than by endpoint.
--
-- The cache is the other half of capability-first. A collector asks for "the profile of this handle" and
-- gets an answer whether that answer came from a search hit, a profile call, or a second call for
-- engagement: the row is keyed by what was learned, not by which call learned it. That is what lets the
-- provider behind the pool change, or a second provider arrive, without the cache becoming wrong or a
-- fact being bought twice.
--
-- `expires_at` rather than a TTL column: freshness is a property of the fact (a follower count is stale in
-- a day, a bio in a month) and the collector that writes the row is the one that knows which it is.
CREATE TABLE IF NOT EXISTS "social_facts" (
	"platform" text NOT NULL,
	"handle" text NOT NULL,
	"capability" text NOT NULL,
	"payload" jsonb NOT NULL,
	"provider" text,
	"learned_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "social_facts_platform_handle_capability_pk" PRIMARY KEY("platform","handle","capability"),
	CONSTRAINT "social_facts_capability_ck" CHECK ("capability" in ('PROFILE', 'POSTS', 'ENGAGEMENT'))
);
--> statement-breakpoint
-- Read by freshness, not by handle: the sweep asks "what is stale" across platforms, so the index is on
-- the column that question filters.
CREATE INDEX IF NOT EXISTS "social_facts_expires_at_idx" ON "social_facts" USING btree ("expires_at");
