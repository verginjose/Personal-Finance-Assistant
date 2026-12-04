-- Apply after the shared expense baseline is restored, before using creator-based edits.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE groups.shared_expenses ADD COLUMN IF NOT EXISTS created_by uuid;
COMMIT;
