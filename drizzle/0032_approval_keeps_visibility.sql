-- Approving an influencer used to lift the hidden flag the signup set, which meant an operator's
-- مخفي من الاكتشاف control was undone by the next approval. Approval now decides approval only, and a
-- new profile is visible by default: the approval gate, not the hidden flag, is what keeps a pending
-- profile out of discovery. This restores the rows the old coupling left hidden and never touches a
-- profile that was approved and then hidden by a person, because those are the ones the flag is for.
UPDATE "influencers" SET "is_visible" = true WHERE "is_visible" = false AND "approval_status" <> 'APPROVED';
