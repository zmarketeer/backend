-- Whether an organization may sign in. Off refuses every account under it, at login and on every
-- request, the same way users.is_active already does; it changes nothing else, and the console's
-- wording has to say so rather than imply its campaigns stopped. Existing organizations start active,
-- which is what they are.
ALTER TABLE "organizations" ADD COLUMN "is_active" boolean NOT NULL DEFAULT true;
