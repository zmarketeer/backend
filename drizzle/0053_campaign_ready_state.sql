-- The state between approval and going live.
--
-- The brand submits a campaign with its transfer receipt attached, an admin reviews the campaign and
-- the money in one pass, and approval lands the campaign here: approved and paid for, waiting for the
-- brand to press start. Going live is the brand's own act, and it is the moment the queued selection
-- becomes real invitations.
--
-- AWAITING_PAYMENT is not removed. Campaigns submitted under the old order - approval first, transfer
-- after - still move through it, and dropping a value from a live enum would rewrite rows that exist.
ALTER TYPE "campaign_status" ADD VALUE IF NOT EXISTS 'READY';
