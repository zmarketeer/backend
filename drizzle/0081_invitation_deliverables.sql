-- What an invitation asks her for, as a list rather than one piece of work per submission.
--
-- A campaign can ask for a Reel, a Post, three Stories and a Maps rating, and until now the invitation had no
-- way to say so: the coverage carried a key and that was the whole vocabulary. Nullable because every
-- invitation written before this has no list, and null means exactly what those rows already did - one
-- deliverable, named by the coverage itself.
ALTER TABLE "invitations" ADD COLUMN IF NOT EXISTS "deliverables" jsonb;
