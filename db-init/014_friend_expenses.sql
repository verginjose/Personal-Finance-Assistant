-- Run after the groups schema has been restored.
BEGIN;
SET LOCAL lock_timeout = '5s';

DO $$ BEGIN
    IF to_regclass('groups.expense_groups') IS NOT NULL THEN
        ALTER TABLE groups.expense_groups
            ADD COLUMN IF NOT EXISTS friend_pair uuid[] CHECK (
                friend_pair IS NULL OR (
                    array_ndims(friend_pair) = 1 AND array_lower(friend_pair, 1) = 1
                    AND cardinality(friend_pair) = 2
                    AND friend_pair[1] IS NOT NULL AND friend_pair[2] IS NOT NULL
                    AND friend_pair[1] < friend_pair[2]
                    AND created_by IN (friend_pair[1], friend_pair[2])
                )
            );

        CREATE UNIQUE INDEX IF NOT EXISTS uq_expense_groups_active_friend_pair
            ON groups.expense_groups (friend_pair)
            WHERE friend_pair IS NOT NULL AND NOT is_deleted;
    END IF;
END $$;

COMMIT;
