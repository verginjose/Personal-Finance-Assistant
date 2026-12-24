BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS finance.change_events (
    id BIGSERIAL PRIMARY KEY,
    xid xid8 NOT NULL DEFAULT pg_current_xact_id(),
    user_id UUID NOT NULL,
    entity VARCHAR(40) NOT NULL,
    operation VARCHAR(20) NOT NULL,
    entity_id VARCHAR(80) NOT NULL,
    group_id BIGINT,
    revision BIGINT,
    mutation_id VARCHAR(128),
    payload JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMP NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_change_events_user_id
    ON finance.change_events (user_id, id);
CREATE INDEX IF NOT EXISTS idx_change_events_created_at
    ON finance.change_events (created_at);

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'pfa_command') THEN
        GRANT SELECT, INSERT, UPDATE, DELETE ON finance.change_events TO pfa_command;
        GRANT USAGE, SELECT ON SEQUENCE finance.change_events_id_seq TO pfa_command;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'pfa_query') THEN
        GRANT SELECT ON finance.change_events TO pfa_query;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'pfa_grafana') THEN
        GRANT SELECT ON finance.change_events TO pfa_grafana;
    END IF;
END
$$;

COMMIT;
