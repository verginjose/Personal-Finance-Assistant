-- OCI reuses these accounts for every run. Keep the accounts and their friendships.
BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '25s';
SET LOCAL work_mem = '1MB';
SELECT pg_advisory_xact_lock(hashtext('varavu-oci-test-cleanup'));
CREATE TEMP TABLE probes ON COMMIT DROP AS
SELECT id FROM auth.users
WHERE email = ANY(string_to_array(:'emails', ','))
  AND email ~ '^probe_[0-9a-f]{12}@example[.]invalid$'
  AND username = split_part(email, '@', 1);
DO $$
BEGIN
    IF (SELECT count(*) FROM probes) <> 20 THEN
        RAISE EXCEPTION 'Expected 20 registered synthetic users';
    END IF;
END $$;
CREATE TEMP TABLE old_groups ON COMMIT DROP AS
SELECT id FROM groups.expense_groups g
WHERE created_by IN (SELECT id FROM probes)
  AND is_deleted
  AND name ~ '^Probe[0-9a-f]{10}$'
  AND created_at < now() - interval '2 hours'
  AND NOT EXISTS (SELECT 1 FROM groups.group_members m WHERE m.group_id = g.id
                  AND m.user_id NOT IN (SELECT id FROM probes))
  AND NOT EXISTS (SELECT 1 FROM groups.shared_expenses e WHERE e.group_id = g.id
                  AND (e.created_by NOT IN (SELECT id FROM probes)
                       OR e.created_at >= now() - interval '2 hours'));
CREATE TEMP TABLE old_expenses ON COMMIT DROP AS
SELECT id FROM groups.shared_expenses WHERE group_id IN (SELECT id FROM old_groups);
CREATE TEMP TABLE old_entries ON COMMIT DROP AS
SELECT id FROM finance.transaction_entries t
WHERE user_id IN (SELECT id FROM probes)
  -- The journey sets transaction dates explicitly, including backdated entries.
  AND updated_at < now() - interval '2 hours'
  AND NOT EXISTS (SELECT 1 FROM groups.expense_transaction_links l
                  WHERE l.transaction_entry_id = t.id
                    AND l.shared_expense_id NOT IN (SELECT id FROM old_expenses));

DELETE FROM activity.group_activities WHERE group_id IN (SELECT id FROM old_groups);
DELETE FROM groups.expense_splits WHERE shared_expense_id IN (SELECT id FROM old_expenses);
DELETE FROM groups.expense_transaction_links WHERE shared_expense_id IN (SELECT id FROM old_expenses);
DELETE FROM groups.shared_expenses WHERE id IN (SELECT id FROM old_expenses);
DELETE FROM groups.group_members WHERE group_id IN (SELECT id FROM old_groups);
DELETE FROM groups.splitwise_import_rows WHERE group_id IN (SELECT id FROM old_groups);
DELETE FROM groups.splitwise_imports WHERE group_id IN (SELECT id FROM old_groups);
DELETE FROM groups.expense_groups WHERE id IN (SELECT id FROM old_groups);

DELETE FROM finance.transaction_goal_allocations WHERE transaction_id IN (SELECT id FROM old_entries);
DELETE FROM finance.subscriptions WHERE user_id IN (SELECT id FROM probes)
  AND source_entry_id IN (SELECT id FROM old_entries);
DELETE FROM finance.transaction_entries WHERE id IN (SELECT id FROM old_entries);
DELETE FROM finance.savings_goals WHERE user_id IN (SELECT id FROM probes)
  AND created_at < now() - interval '2 hours';
DELETE FROM finance.category_budgets WHERE user_id IN (SELECT id FROM probes)
  AND created_at < now() - interval '2 hours';
DELETE FROM finance.notifications WHERE user_id IN (SELECT id FROM probes)
  AND created_at < now() - interval '2 hours';
DELETE FROM finance.change_events WHERE user_id IN (SELECT id FROM probes)
  AND created_at < now() - interval '2 hours';
DELETE FROM finance.idempotency_records WHERE user_id IN (SELECT id FROM probes)
  AND created_at < now() - interval '2 hours';
DELETE FROM finance.outbox_events WHERE user_id IN (SELECT id FROM probes)
  AND status = 'PROCESSED' AND created_at < now() - interval '2 hours';
-- The users table lacks created_at. For the disposable signup check only,
-- the email binds the UTC timestamp and nonce to this deployment's cleanup key.
-- Leave all users with application data, verified addresses or elevated roles alone.
DELETE FROM auth.users u
WHERE u.username ~ '^oci_[0-9]{8}T[0-9]{6}Z_[0-9a-f]{8}$'
  AND substring(u.username FROM 5 FOR 16) <
      to_char((now() AT TIME ZONE 'UTC') - interval '2 hours', 'YYYYMMDD"T"HH24MISS"Z"')
  AND u.email = 'journey_' || left(encode(sha256(convert_to(
      u.username || ':' || (SELECT key FROM verifier), 'UTF8')), 'hex'), 32) || '@example.invalid'
  AND u.role = 'USER' AND u.recovery_email_verified IS FALSE
  AND u.id NOT IN (SELECT id FROM probes)
  AND NOT EXISTS (SELECT 1 FROM finance.transaction_entries WHERE user_id = u.id)
  AND NOT EXISTS (SELECT 1 FROM groups.group_members WHERE user_id = u.id)
  AND NOT EXISTS (SELECT 1 FROM finance.savings_goals WHERE user_id = u.id)
  AND NOT EXISTS (SELECT 1 FROM finance.category_budgets WHERE user_id = u.id)
  AND NOT EXISTS (SELECT 1 FROM finance.subscriptions WHERE user_id = u.id);
\if :apply
COMMIT;
\else
ROLLBACK;
\endif
