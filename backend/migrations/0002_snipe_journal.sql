-- ── Snipe journal: each snipe, what it was bought on and how it ended ───────
--
-- Kept so the sniper's win rate is measured from finished trades and the
-- automatic filter can be tuned toward what wins. Rows are tied to a hash of
-- the browser's keeper key, never the key itself.

CREATE TABLE IF NOT EXISTS arctos.snipe_journal (
    owner      TEXT        NOT NULL,
    id         TEXT        NOT NULL,
    -- chain:address of the token.
    key        TEXT        NOT NULL,
    -- launch, curve, smart, filters or manual.
    lane       TEXT        NOT NULL,
    -- Unix milliseconds.
    opened_at  BIGINT      NOT NULL,
    closed_at  BIGINT,
    pnl_usd    DOUBLE PRECISION,
    body       JSONB       NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (owner, id)
);
CREATE INDEX IF NOT EXISTS snipe_journal_owner_opened
    ON arctos.snipe_journal (owner, opened_at DESC);

ALTER TABLE arctos.snipe_journal ENABLE ROW LEVEL SECURITY;

INSERT INTO arctos.schema_migrations (version, name)
VALUES (2, 'snipe journal') ON CONFLICT (version) DO NOTHING;
