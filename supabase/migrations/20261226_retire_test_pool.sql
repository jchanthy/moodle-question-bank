-- Phase 1 Test pool retirement:
-- Move any questions currently in the 'testing' pool back to Admin review ('pending_review'),
-- and close any open test rooms so old share links/codes stop accepting attempts.
-- Existing tables, columns, and RPCs are preserved so Phase 1 remains reversible.

UPDATE questions
SET status = 'pending_review',
    metadata = COALESCE(metadata, '{}'::jsonb)
      || jsonb_build_object('test_pool_retired_at', now())
WHERE status = 'testing';

UPDATE test_rooms
SET is_active = false
WHERE is_active = true;
