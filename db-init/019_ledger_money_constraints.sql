-- Apply to a restored schema after reviewing the read-only money preflight.
BEGIN;
SET LOCAL lock_timeout = '5s';

DO $$
DECLARE
    currencies text[] := ARRAY['INR','USD','EUR','GBP','AED','AUD','CAD','CHF','CNY',
                               'SGD','HKD','NZD','SEK','ZAR','BRL','MXN','THB','MYR','PHP'];
    spec record;
    target regclass;
BEGIN
    FOR spec IN SELECT * FROM (VALUES
        ('finance.transaction_entries', 'transaction_entries_money_check', 'amount'),
        ('finance.category_budgets', 'category_budgets_money_check', 'budget_amount'),
        ('finance.savings_goals', 'savings_goals_money_check', 'target_amount'),
        ('finance.subscriptions', 'subscriptions_money_check', 'amount'),
        ('groups.shared_expenses', 'shared_expenses_money_check', 'amount')
    ) AS checks(relation, constraint_name, amount_column)
    LOOP
        target := spec.relation::regclass;
        IF NOT EXISTS (
            SELECT 1 FROM pg_constraint WHERE conrelid=target AND conname=spec.constraint_name
        ) THEN
            EXECUTE format(
                'ALTER TABLE %s ADD CONSTRAINT %I CHECK (
                    %I IS NOT NULL AND %I BETWEEN 0.01 AND 9999999999.99 AND scale(%I) <= 2
                    AND currency IS NOT NULL AND currency = ANY (%L::text[])
                ) NOT VALID',
                target, spec.constraint_name, spec.amount_column, spec.amount_column,
                spec.amount_column, currencies
            );
        END IF;
    END LOOP;
END $$;

COMMIT;
