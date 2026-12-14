-- Her own photo, as a key into the private store rather than a URL.
--
-- The app already draws an avatar from whichever linked account it has. This is the picture she chose for
-- herself, and it is stored as the object key: a URL would be a link that expires, and a public one would
-- outlive her decision to remove it. The read signs a short-lived link each time instead.
ALTER TABLE "influencers"
  ADD COLUMN IF NOT EXISTS "photo_key" text;
