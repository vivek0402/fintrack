// express-rate-limit store backed by Postgres so limits hold across N instances.
// Fixed window: one row per key, reset when its window expires. Each increment
// is a single atomic upsert (no read-then-write race between instances).

class PgRateLimitStore {
    constructor({ pool, prefix } = {}) {
        if (!pool) throw new Error('PgRateLimitStore: pool is required');
        if (!prefix) throw new Error('PgRateLimitStore: prefix is required');
        this.pool = pool;
        this.prefix = prefix;
        this.windowMs = 60 * 1000; // placeholder; init() always overwrites it
        // Counters live in the shared DB, so keys are visible to every instance.
        this.localKeys = false;
    }

    init(options) {
        this.windowMs = options.windowMs;
    }

    _key(key) {
        return `${this.prefix}:${key}`;
    }

    async increment(key) {
        const { rows } = await this.pool.query(
            `INSERT INTO rate_limit_hits AS r (key, hits, reset_at)
             VALUES ($1, 1, NOW() + ($2 * INTERVAL '1 millisecond'))
             ON CONFLICT (key) DO UPDATE SET
                 hits = CASE WHEN r.reset_at <= NOW() THEN 1 ELSE r.hits + 1 END,
                 reset_at = CASE WHEN r.reset_at <= NOW()
                                 THEN NOW() + ($2 * INTERVAL '1 millisecond')
                                 ELSE r.reset_at END
             RETURNING hits, reset_at`,
            [this._key(key), this.windowMs]
        );
        return { totalHits: Number(rows[0].hits), resetTime: new Date(rows[0].reset_at) };
    }

    async decrement(key) {
        // express-rate-limit calls this from a fire-and-forget promise, so a
        // rejection would be an unhandled rejection (process exit). Never reject.
        try {
            await this.pool.query(
                'UPDATE rate_limit_hits SET hits = GREATEST(hits - 1, 0) WHERE key = $1 AND reset_at > NOW()',
                [this._key(key)]
            );
        } catch (err) {
            console.error('[RateLimitStore] decrement failed:', err.message);
        }
    }

    async resetKey(key) {
        try {
            await this.pool.query('DELETE FROM rate_limit_hits WHERE key = $1', [this._key(key)]);
        } catch (err) {
            console.error('[RateLimitStore] resetKey failed:', err.message);
        }
    }
}

async function pruneRateLimitHits(pool) {
    const res = await pool.query('DELETE FROM rate_limit_hits WHERE reset_at < NOW()');
    return res.rowCount;
}

module.exports = { PgRateLimitStore, pruneRateLimitHits };
