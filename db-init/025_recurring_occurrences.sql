BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE finance.transaction_entries
    ADD COLUMN IF NOT EXISTS recurring_source_id bigint REFERENCES finance.transaction_entries(id),
    ADD COLUMN IF NOT EXISTS scheduled_occurrence date;

CREATE UNIQUE INDEX IF NOT EXISTS transaction_entries_recurring_occurrence_uidx
    ON finance.transaction_entries (recurring_source_id, scheduled_occurrence);

UPDATE finance.transaction_entries
SET recurring_period = NULL, next_run_date = NULL
WHERE NOT recurring AND (recurring_period IS NOT NULL OR next_run_date IS NOT NULL);

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT FROM pg_constraint WHERE conrelid = 'finance.transaction_entries'::regclass
          AND conname = 'transaction_entries_recurrence_state_check'
    ) THEN
        ALTER TABLE finance.transaction_entries
            ADD CONSTRAINT transaction_entries_recurrence_state_check CHECK (
                (NOT recurring AND recurring_period IS NULL AND next_run_date IS NULL)
                OR (recurring AND (
                    deleted_at IS NOT NULL OR (
                        recurring_period IS NOT NULL
                        AND recurring_period IN ('DAILY', 'WEEKLY', 'MONTHLY', 'YEARLY')
                        AND next_run_date IS NOT NULL
                        AND next_run_date::date > created_at::date
                    )
                ))
            ) NOT VALID;
    END IF;
    IF NOT EXISTS (
        SELECT FROM pg_constraint WHERE conrelid = 'finance.transaction_entries'::regclass
          AND conname = 'transaction_entries_occurrence_identity_check'
    ) THEN
        ALTER TABLE finance.transaction_entries
            ADD CONSTRAINT transaction_entries_occurrence_identity_check CHECK (
                (recurring_source_id IS NULL) = (scheduled_occurrence IS NULL)
            );
    END IF;
END
$$;

COMMIT;
