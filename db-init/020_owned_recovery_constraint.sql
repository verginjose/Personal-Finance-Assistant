-- Run directly in psql using ON_ERROR_STOP. PostgreSQL builds the index
-- concurrently, so this file cannot run inside an outer transaction.
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS uq_transaction_entries_owner_id
    ON finance.transaction_entries (user_id, id);

BEGIN;
SET LOCAL lock_timeout = '5s';
DO $$ BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_index
        WHERE indexrelid = 'finance.uq_transaction_entries_owner_id'::regclass
          AND indisvalid AND indisunique
    ) THEN
        RAISE EXCEPTION 'Review and rebuild the invalid transaction owner index';
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'finance.transaction_entries'::regclass
          AND conname = 'transaction_entries_owned_original_fkey'
    ) THEN
        ALTER TABLE finance.transaction_entries
            ADD CONSTRAINT transaction_entries_owned_original_fkey
            FOREIGN KEY (user_id, original_transaction_id)
            REFERENCES finance.transaction_entries (user_id, id)
            NOT VALID;
    END IF;
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'finance.transaction_entries'::regclass
          AND conname = 'transaction_entries_reporting_kind_check'
    ) THEN
        ALTER TABLE finance.transaction_entries
            ADD CONSTRAINT transaction_entries_reporting_kind_check
            CHECK (type IS NOT NULL AND type IN ('INCOME','EXPENSE')
                   AND (transaction_kind IS NULL OR transaction_kind IN
                        ('STANDARD','TRANSFER','INVESTMENT','REFUND','REIMBURSEMENT')))
            NOT VALID;
    END IF;
END $$;
COMMIT;
