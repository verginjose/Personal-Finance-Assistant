-- Apply to existing databases before deploying the expanded category catalog.
-- Fresh installations may run this before the application tables exist.
BEGIN;
DO $$
DECLARE
    expense_keys TEXT[] := ARRAY[
        'BANK_CHARGES', 'BICYCLE', 'BOOKS_AND_COURSES', 'BOOKS_AND_MAGAZINES', 'BUS_AND_TRAIN', 'CAB_AND_AUTO',
        'CAR', 'CARD_FEES', 'CHARITY_AND_DONATIONS', 'CHILDCARE', 'CLEANING', 'CLOTHING',
        'CLOUD_STORAGE', 'COACHING', 'COFFEE_AND_SNACKS', 'CREDIT_CARD_PAYMENT', 'CRYPTO', 'DOCTOR_AND_CLINIC',
        'DOMESTIC_HELP', 'EDUCATION', 'ELDER_CARE', 'ELECTRICITY', 'ELECTRONICS', 'EMERGENCY_FUND',
        'FINES_AND_PENALTIES', 'FIXED_DEPOSIT', 'FLIGHT_AND_TRAIN', 'FOOD_DELIVERY', 'FUEL', 'FURNITURE',
        'GAMING', 'GAS', 'GIFTS_GIVEN', 'GROCERIES', 'GYM_AND_FITNESS', 'HEALTH_INSURANCE',
        'HOME_APPLIANCES', 'HOME_LOAN_EMI', 'HOME_MAINTENANCE', 'HOME_SERVICES', 'HOTEL_AND_STAYS', 'HOUSEHOLD_SUPPLIES',
        'INSURANCE', 'INTERNET', 'LIFE_INSURANCE', 'LIQUOR', 'LOAN_INTEREST', 'LOAN_REPAYMENT',
        'MEDICAL_EXPENSES', 'MEDICINES', 'MENTAL_WELLNESS', 'MOBILE_PHONE', 'MOVIES', 'MOVIES_AND_EVENTS',
        'MUSIC', 'MUTUAL_FUNDS_SIP', 'OTHERS', 'OTHER_ENTERTAINMENT', 'OTHER_FOOD_AND_DRINK', 'OTHER_HOME',
        'OTHER_LIFE', 'OTHER_TRANSPORTATION', 'OTHER_UTILITIES', 'OTT_SUBSCRIPTIONS', 'PARKING_AND_TOLLS', 'PERSONAL_CARE',
        'PETS', 'PLANE', 'PROFESSIONAL_MEMBERSHIPS', 'PROPERTY_TAX', 'PUBLIC_TRANSPORT', 'RENT',
        'RESTAURANTS', 'SETTLEMENT', 'SOCIETY_MAINTENANCE', 'SOFTWARE_SUBSCRIPTIONS', 'SPORTS', 'SPORTS_AND_HOBBIES',
        'STOCKS_AND_TRADING', 'STUDENT_LOAN_EMI', 'TAXES', 'TRASH', 'TRAVEL_VACATION', 'TUITION_AND_FEES',
        'TV_PHONE_INTERNET', 'VEHICLE_EMI', 'VEHICLE_INSURANCE', 'VEHICLE_MAINTENANCE', 'WATER'
    ];
    all_keys TEXT[] := ARRAY[
        'BANK_CHARGES', 'BICYCLE', 'BONUS', 'BOOKS_AND_COURSES', 'BOOKS_AND_MAGAZINES', 'BORROWING',
        'BUSINESS', 'BUS_AND_TRAIN', 'CAB_AND_AUTO', 'CAPITAL_GAINS', 'CAR', 'CARD_FEES',
        'CASHBACK_REWARDS', 'CHARITY_AND_DONATIONS', 'CHILDCARE', 'CLEANING', 'CLOTHING', 'CLOUD_STORAGE',
        'COACHING', 'COFFEE_AND_SNACKS', 'COMMISSION', 'CREDIT_CARD_PAYMENT', 'CRYPTO', 'DIVIDENDS',
        'DOCTOR_AND_CLINIC', 'DOMESTIC_HELP', 'EDUCATION', 'ELDER_CARE', 'ELECTRICITY', 'ELECTRONICS',
        'EMERGENCY_FUND', 'FINES_AND_PENALTIES', 'FIXED_DEPOSIT', 'FLIGHT_AND_TRAIN', 'FOOD_DELIVERY', 'FREELANCE',
        'FUEL', 'FURNITURE', 'GAMING', 'GAS', 'GIFTS_GIVEN', 'GIFTS_RECEIVED',
        'GOAL', 'GOVT_BENEFITS', 'GROCERIES', 'GYM_AND_FITNESS', 'HEALTH_INSURANCE', 'HOME_APPLIANCES',
        'HOME_LOAN_EMI', 'HOME_MAINTENANCE', 'HOME_SERVICES', 'HOTEL_AND_STAYS', 'HOUSEHOLD_SUPPLIES', 'INSURANCE',
        'INTEREST', 'INTERNET', 'INVESTMENTS', 'INVESTMENT_WITHDRAWAL', 'LENDING', 'LIFE_INSURANCE',
        'LIQUOR', 'LOAN_INTEREST', 'LOAN_PRINCIPAL', 'LOAN_REPAYMENT', 'MEDICAL_EXPENSES', 'MEDICINES',
        'MENTAL_WELLNESS', 'MOBILE_PHONE', 'MOVIES', 'MOVIES_AND_EVENTS', 'MUSIC', 'MUTUAL_FUNDS_SIP',
        'OTHERS', 'OTHER_ENTERTAINMENT', 'OTHER_FOOD_AND_DRINK', 'OTHER_HOME', 'OTHER_INCOME', 'OTHER_LIFE',
        'OTHER_TRANSPORTATION', 'OTHER_UTILITIES', 'OTT_SUBSCRIPTIONS', 'OWN_ACCOUNT_TRANSFER', 'PARKING_AND_TOLLS', 'PENSION',
        'PERSONAL_CARE', 'PETS', 'PLANE', 'PROFESSIONAL_MEMBERSHIPS', 'PROPERTY_TAX', 'PUBLIC_TRANSPORT',
        'RENT', 'RENTAL_INCOME', 'RESTAURANTS', 'SALARY', 'SETTLEMENT', 'SIDE_HUSTLE',
        'SOCIETY_MAINTENANCE', 'SOFTWARE_SUBSCRIPTIONS', 'SPORTS', 'SPORTS_AND_HOBBIES', 'STOCKS_AND_TRADING', 'STUDENT_LOAN_EMI',
        'TAXES', 'TAX_REFUND', 'TRASH', 'TRAVEL_VACATION', 'TUITION_AND_FEES', 'TV_PHONE_INTERNET',
        'VEHICLE_EMI', 'VEHICLE_INSURANCE', 'VEHICLE_MAINTENANCE', 'WATER'
    ];
    target RECORD;
    allowed TEXT[];
    relation REGCLASS;
    prior_check RECORD;
BEGIN
    FOR target IN SELECT * FROM (VALUES
        ('finance.transaction_entries', 'category', 'transaction_entries_category_check'),
        ('finance.category_budgets', 'expense_category', 'category_budgets_expense_category_check'),
        ('groups.shared_expenses', 'expense_category', 'shared_expenses_expense_category_check')
    ) AS tables(name, column_name, constraint_name)
    LOOP
        relation := to_regclass(target.name);
        IF relation IS NULL THEN
            CONTINUE;
        END IF;
        allowed := CASE WHEN target.name = 'groups.shared_expenses' THEN expense_keys ELSE all_keys END;
        FOR prior_check IN
            SELECT c.conname
            FROM pg_constraint c
            JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
            WHERE c.conrelid = relation AND c.contype = 'c'
              AND a.attname = target.column_name AND array_length(c.conkey, 1) = 1
              AND pg_get_constraintdef(c.oid) LIKE '%ANY%'
        LOOP
            EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', relation, prior_check.conname);
        END LOOP;
        EXECUTE format('ALTER TABLE %s DROP CONSTRAINT IF EXISTS %I', relation, target.constraint_name);
        EXECUTE format('ALTER TABLE %s ADD CONSTRAINT %I CHECK (%I = ANY (%L::text[]))',
                       relation, target.constraint_name, target.column_name, allowed);
    END LOOP;
END $$;
DO $$
BEGIN
    IF to_regclass('groups.shared_expenses') IS NOT NULL THEN
        CREATE INDEX IF NOT EXISTS idx_shared_expenses_group_effective_date
            ON groups.shared_expenses (group_id, (COALESCE(expense_date, created_at)) DESC, id DESC);
    END IF;
END $$;
-- A completed CSV can be replayed safely after a timeout or a retry.
CREATE TABLE IF NOT EXISTS groups.splitwise_imports (
    group_id BIGINT NOT NULL,
    file_hash TEXT NOT NULL,
    imported_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (group_id, file_hash)
);
COMMIT;
