-- Make repeated Splitwise CSV imports incremental. A weekly export normally
-- contains the group's whole history; remembering how many times each row
-- fingerprint was imported lets the importer add only rows it has not seen.
--
-- The fingerprint is built from the CSV row itself (date, description, raw
-- category, cost, currency and participant balance changes), not from local
-- member IDs, so a re-export with reordered participant columns still matches.
-- An edited Splitwise row gets a new fingerprint and is imported as new; the
-- CSV export carries no expense ID. Apply to existing databases by hand
-- (CREATE TABLE IF NOT EXISTS is safe to retry).
BEGIN;
CREATE TABLE IF NOT EXISTS groups.splitwise_import_rows (
    group_id BIGINT NOT NULL,
    fingerprint TEXT NOT NULL,
    occurrences INTEGER NOT NULL CHECK (occurrences > 0),
    imported_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (group_id, fingerprint)
);
COMMIT;
