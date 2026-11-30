-- Shared fixed-window counters for security-relevant rate limiters so the
-- limits hold across N backend instances (see middleware/pgRateLimitStore.js).
CREATE TABLE IF NOT EXISTS rate_limit_hits (
    key      TEXT PRIMARY KEY,
    hits     INTEGER NOT NULL,
    reset_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_rate_limit_hits_reset_at ON rate_limit_hits (reset_at);
