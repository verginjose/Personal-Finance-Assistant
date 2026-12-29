CREATE TABLE IF NOT EXISTS auth.refresh_sessions (
    sid uuid PRIMARY KEY,
    user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    token_hash bytea NOT NULL UNIQUE,
    previous_hash bytea,
    rotation_nonce uuid,
    grace_until timestamptz,
    expires_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS refresh_sessions_owner ON auth.refresh_sessions(user_id);
CREATE INDEX IF NOT EXISTS refresh_sessions_expiry ON auth.refresh_sessions(expires_at);
CREATE INDEX IF NOT EXISTS refresh_sessions_previous ON auth.refresh_sessions(previous_hash);
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'pfa_auth') THEN
        GRANT SELECT, INSERT, UPDATE, DELETE ON auth.refresh_sessions TO pfa_auth;
    END IF;
END
$$;
