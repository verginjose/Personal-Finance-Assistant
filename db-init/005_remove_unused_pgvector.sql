-- Remove the unused pgvector seed table and extension.
--
-- On an existing database, run this once on the primary BEFORE replacing the
-- pgvector/pgvector image with plain PostgreSQL. The init directory is only
-- run automatically when PGDATA is empty; the replica receives this DDL via
-- streaming replication.
DROP TABLE IF EXISTS finance.financial_rules;
DROP EXTENSION IF EXISTS vector;
