-- What a campaign asks for, authored once and copied onto the invitations it sends.
--
-- The invitation is the thing she answers, so it keeps its own copy: editing the campaign later must not
-- rewrite what a person was already asked for. Nullable, and null means what every campaign before this
-- meant - one deliverable, named by the coverage itself.
ALTER TABLE "campaigns" ADD COLUMN IF NOT EXISTS "deliverables" jsonb;
