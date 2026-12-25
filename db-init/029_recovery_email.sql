-- Existing and new accounts are never implicitly enrolled in email recovery.
ALTER TABLE auth.users ADD COLUMN IF NOT EXISTS recovery_email_verified BOOLEAN NOT NULL DEFAULT FALSE;
