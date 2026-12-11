BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE finance.subscriptions
    ADD COLUMN IF NOT EXISTS source_entry_id bigint REFERENCES finance.transaction_entries(id),
    ADD COLUMN IF NOT EXISTS source_enabled boolean NOT NULL DEFAULT true,
    ADD COLUMN IF NOT EXISTS name_locked boolean NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS amount_locked boolean NOT NULL DEFAULT false;

CREATE UNIQUE INDEX IF NOT EXISTS subscriptions_source_uidx
    ON finance.subscriptions (source_entry_id);

COMMIT;
