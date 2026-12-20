-- Notification rows written before 14 Dec 2026 point at /chat, which nothing serves.
--
-- The emitters were corrected in 36bbf75 (#299) - an admin's chat notification now targets /chats, the console's
-- route - but a notification already in someone's list keeps the target it was written with. A row is not
-- re-rendered from the emitters, so the fix going forward left every existing row pointing at a path that
-- answers nothing: the console draws the row, the person taps it, and lands on a 404.
--
-- The correction is deliberately narrow: only the exact value '/chat' moves, nothing else is touched, and a row
-- that already says '/chats' is left alone. The count is raised as a notice rather than swallowed, so the deploy
-- log says how many rows were affected instead of leaving it to be guessed.
--
-- Guarded like every migration since 0074: production's schema does not have to match the journal.
DO $$
DECLARE
  corrected integer;
BEGIN
  IF to_regclass('public.notifications') IS NULL THEN
    RAISE NOTICE 'notifications is absent, so no chat action targets are corrected here';
    RETURN;
  END IF;
  UPDATE "notifications" SET "action_target" = '/chats' WHERE "action_target" = '/chat';
  GET DIAGNOSTICS corrected = ROW_COUNT;
  RAISE NOTICE 'notification action targets corrected from /chat to /chats: % rows', corrected;
END $$;
