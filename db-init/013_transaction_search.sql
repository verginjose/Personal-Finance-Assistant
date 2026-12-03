-- Run as a script on the PostgreSQL primary, outside a transaction.
-- On first boot this can run before the ledger table is restored.
CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public;

-- An interrupted concurrent build can leave an unusable index with the same
-- name. Remove only those invalid ledger indexes before retrying.
SELECT format('DROP INDEX CONCURRENTLY %I.%I', n.nspname, c.relname)
FROM pg_index i
JOIN pg_class c ON c.oid = i.indexrelid
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE i.indrelid = to_regclass('finance.transaction_entries')
  AND NOT i.indisvalid
  AND n.nspname = 'finance'
  AND c.relname IN ('idx_transaction_name_trgm', 'idx_transaction_description_trgm')
\gexec

SELECT format(
    'CREATE INDEX CONCURRENTLY IF NOT EXISTS %I ON finance.transaction_entries USING gin (%I public.gin_trgm_ops) WHERE deleted_at IS NULL',
    index_name, field
)
FROM (VALUES
    ('idx_transaction_name_trgm', 'name'),
    ('idx_transaction_description_trgm', 'description')
) AS search_indexes(index_name, field)
WHERE to_regclass('finance.transaction_entries') IS NOT NULL
\gexec
