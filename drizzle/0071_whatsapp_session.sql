-- The WhatsApp link the platform holds, and nothing else.
--
-- One row, not one per brand: a single number answers for the platform, and two rows would mean two
-- sockets fighting over the same account. The unique index on `singleton` is what enforces that in the
-- database rather than in a service somebody can call twice.
--
-- The Baileys credentials and the pairing code are stored sealed, not in the clear: a copy of this
-- table must not be enough to take over the number, the same property the hashed refresh tokens
-- already give us elsewhere. The seal key is derived from JWT_SECRET with a purpose string, so it is
-- never stored beside what it protects.
--
-- `heartbeat_at` is what makes the state honest. It is written by the process that owns the socket
-- while the socket is up; a reader treats a heartbeat older than a minute as disconnected. Without it,
-- a crash-loop and a healthy link look identical from the outside, and a console would say "linked"
-- about a session that has not been alive since the last deploy.

--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "whatsapp_session" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "singleton" boolean NOT NULL DEFAULT true,
  "creds_sealed" text,
  "phone_number" text,
  "linked_at" timestamp with time zone,
  "heartbeat_at" timestamp with time zone,
  "qr_sealed" text,
  "qr_expires_at" timestamp with time zone,
  "pair_requested_at" timestamp with time zone,
  "unlink_requested_at" timestamp with time zone,
  "updated_at" timestamp with time zone NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "whatsapp_session_singleton_uq" ON "whatsapp_session" ("singleton");
