-- Minimal synthetic schema for the command API integration tests.
-- The application baseline schema is a separate release deliverable.
DO $$ BEGIN
    IF current_database() <> 'varavu_test' THEN
        RAISE EXCEPTION 'ledger fixture requires a fresh varavu_test database';
    END IF;
END $$;
CREATE SCHEMA finance;
CREATE SCHEMA groups;
CREATE SCHEMA activity;

CREATE TABLE finance.transaction_entries (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    user_id uuid NOT NULL,
    name text NOT NULL,
    amount numeric(12,2) NOT NULL,
    type text NOT NULL,
    category text,
    currency text NOT NULL,
    description text,
    created_at timestamp NOT NULL,
    updated_at timestamp,
    recurring boolean NOT NULL,
    recurring_period text,
    next_run_date timestamp,
    deleted_at timestamp,
    receipt_url text,
    transaction_kind text,
    original_transaction_id bigint REFERENCES finance.transaction_entries(id),
    subcategory text
);
CREATE TABLE finance.transaction_goal_allocations (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    transaction_id bigint UNIQUE REFERENCES finance.transaction_entries(id),
    goal_id bigint,
    amount numeric(12,2),
    created_at timestamp NOT NULL DEFAULT now()
);
CREATE TABLE finance.outbox_events (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    user_id uuid NOT NULL,
    event_type text NOT NULL,
    entity_id bigint NOT NULL,
    status text NOT NULL,
    created_at timestamp NOT NULL
);
CREATE TABLE finance.idempotency_records (
    user_id uuid NOT NULL,
    idempotency_key text NOT NULL,
    transaction_id bigint,
    created_at timestamp NOT NULL,
    PRIMARY KEY (user_id, idempotency_key)
);
CREATE TABLE groups.expense_groups (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    name text NOT NULL,
    description text,
    created_by uuid NOT NULL,
    currency text NOT NULL,
    created_at timestamp NOT NULL DEFAULT now(),
    is_deleted boolean NOT NULL DEFAULT false,
    friend_pair uuid[]
);
CREATE TABLE groups.group_members (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    group_id bigint NOT NULL REFERENCES groups.expense_groups(id),
    user_id uuid NOT NULL,
    name text NOT NULL,
    status text NOT NULL,
    role text NOT NULL,
    is_archived boolean NOT NULL DEFAULT false,
    joined_at timestamp NOT NULL DEFAULT now(),
    UNIQUE (group_id, user_id)
);
CREATE TABLE groups.shared_expenses (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    group_id bigint NOT NULL REFERENCES groups.expense_groups(id),
    description text NOT NULL,
    amount numeric(12,2) NOT NULL,
    currency text NOT NULL,
    paid_by uuid NOT NULL,
    split_type text NOT NULL,
    expense_category text,
    expense_date timestamp,
    created_at timestamp NOT NULL,
    receipt_url text
);
CREATE TABLE groups.expense_splits (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    shared_expense_id bigint NOT NULL REFERENCES groups.shared_expenses(id),
    user_id uuid NOT NULL,
    user_name text,
    amount numeric(12,2) NOT NULL,
    is_settled boolean NOT NULL,
    settled_at timestamp
);
CREATE TABLE groups.expense_transaction_links (
    shared_expense_id bigint NOT NULL REFERENCES groups.shared_expenses(id),
    user_id uuid NOT NULL,
    transaction_entry_id bigint UNIQUE NOT NULL REFERENCES finance.transaction_entries(id)
);
CREATE TABLE activity.group_activities (
    group_id bigint NOT NULL,
    actor_user_id uuid NOT NULL,
    actor_name text NOT NULL,
    activity_type text NOT NULL,
    message text NOT NULL,
    reference_id bigint NOT NULL,
    created_at timestamp NOT NULL
);
CREATE TABLE finance.savings_goals (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    user_id uuid NOT NULL,
    name text NOT NULL,
    target_amount numeric(12,2) NOT NULL,
    saved_amount numeric(12,2) NOT NULL DEFAULT 0,
    currency text NOT NULL,
    description text,
    deadline date,
    created_at timestamp NOT NULL DEFAULT now(),
    completed_at timestamp,
    active boolean NOT NULL DEFAULT true,
    priority text NOT NULL DEFAULT 'MEDIUM'
);
CREATE TABLE finance.category_budgets (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    user_id uuid NOT NULL,
    expense_category text NOT NULL,
    budget_amount numeric(12,2) NOT NULL,
    period text NOT NULL,
    currency text NOT NULL,
    active boolean NOT NULL DEFAULT true,
    carry_forward boolean NOT NULL DEFAULT false,
    custom_start_date date,
    custom_end_date date,
    created_at timestamp NOT NULL DEFAULT now(),
    UNIQUE (user_id, expense_category, period)
);
CREATE TABLE finance.subscriptions (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    user_id uuid NOT NULL,
    name text NOT NULL,
    amount numeric(12,2) NOT NULL,
    currency text NOT NULL,
    period text NOT NULL,
    next_charge_date date,
    days_until_charge integer NOT NULL DEFAULT 0,
    active boolean NOT NULL DEFAULT true,
    period_locked boolean NOT NULL DEFAULT false
);
