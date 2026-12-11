BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE finance.outbox_events
    ADD COLUMN IF NOT EXISTS attempt_count integer NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS next_attempt_at timestamp NOT NULL DEFAULT now(),
    ADD COLUMN IF NOT EXISTS last_attempt_at timestamp,
    ADD COLUMN IF NOT EXISTS last_error varchar(160),
    ADD COLUMN IF NOT EXISTS lease_token uuid,
    ADD COLUMN IF NOT EXISTS processed_at timestamp,
    ADD COLUMN IF NOT EXISTS failed_at timestamp;

CREATE INDEX IF NOT EXISTS outbox_eligible_idx
    ON finance.outbox_events (next_attempt_at, id) WHERE status = 'PENDING';
CREATE INDEX IF NOT EXISTS outbox_processed_retention_idx
    ON finance.outbox_events (coalesce(processed_at, created_at), id) WHERE status = 'PROCESSED';

COMMIT;
