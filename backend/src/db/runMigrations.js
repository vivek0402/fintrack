const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const LEASE_ID = 1;

// Instances serialize their boot migrations through a single-row lease table,
// not a Postgres advisory lock. Session advisory locks do not work through
// Supabase's transaction pooler (6543): lock and unlock can land on different
// backends and the lock leaks. A lease row works through any pooler, and it is
// crash-safe because it expires on its own if the holder dies.
const LEASE_TABLE_SQL = `CREATE TABLE IF NOT EXISTS migration_lease (
    id INTEGER PRIMARY KEY CHECK (id = ${LEASE_ID}),
    holder TEXT NOT NULL,
    expires_at TIMESTAMPTZ NOT NULL
)`;

const ACQUIRE_SQL = `INSERT INTO migration_lease (id, holder, expires_at)
     VALUES (${LEASE_ID}, $1, NOW() + ($2 * INTERVAL '1 millisecond'))
     ON CONFLICT (id) DO UPDATE SET holder = EXCLUDED.holder, expires_at = EXCLUDED.expires_at
     WHERE migration_lease.expires_at < NOW()
     RETURNING holder`;
const RENEW_SQL = `UPDATE migration_lease SET expires_at = NOW() + ($2 * INTERVAL '1 millisecond') WHERE id = ${LEASE_ID} AND holder = $1`;
const RELEASE_SQL = `DELETE FROM migration_lease WHERE id = ${LEASE_ID} AND holder = $1`;

const defaultSleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

// Runs pending *.sql migrations, one instance at a time (see lease note above).
async function runMigrations(pool, migrationsDir, {
    pollMs = 2000,
    maxWaitMs = 10 * 60 * 1000,
    leaseMs = 5 * 60 * 1000,
    sleep = defaultSleep,
} = {}) {
    const files = fs.readdirSync(migrationsDir).filter(f => f.endsWith('.sql')).sort();
    const holder = `${process.env.RENDER_INSTANCE_ID || os.hostname()}:${process.pid}:${crypto.randomUUID()}`;
    const leaseSecs = Math.round(leaseMs / 1000);

    const client = await pool.connect();
    let acquired = false;
    try {
        // Must exist before migrations run, so it is not a numbered migration.
        // Two instances racing the CREATE can hit a unique/duplicate error.
        try {
            await client.query(LEASE_TABLE_SQL);
        } catch (err) {
            if (err.code !== '23505' && err.code !== '42P07') throw err;
        }

        // Poll so the wait is bounded: if another instance is migrating we wait
        // for it, but never forever.
        let waited = 0;
        let warned = false;
        for (;;) {
            const { rows } = await client.query(ACQUIRE_SQL, [holder, leaseMs]);
            if (rows.length > 0) { acquired = true; break; }
            if (!warned) {
                console.log(`[Migrations] waiting for migration lease (another instance is migrating; a crashed holder's lease expires after ${leaseSecs}s)...`);
                warned = true;
            }
            if (waited >= maxWaitMs) {
                // Don't throw/exit: another instance is presumably migrating, and
                // exiting would just crash-loop this one.
                console.error(`[Migrations] gave up waiting for migration lease after ${Math.round(waited / 1000)}s (a crashed holder's lease expires after ${leaseSecs}s) — skipping migrations on this instance`);
                return;
            }
            await sleep(pollMs);
            waited += pollMs;
        }

        // Read the applied set only AFTER taking the lease, so an instance that
        // waited sees the other instance's work and skips it.
        // Skip files already applied — avoids re-executing all migrations (catalog
        // IO on every CREATE ... IF NOT EXISTS) on every single server boot.
        let applied = new Set();
        try {
            const { rows } = await client.query(
                `SELECT filename FROM schema_migrations_log WHERE status = 'success'`
            );
            applied = new Set(rows.map(r => r.filename));
        } catch { /* log table absent on a fresh DB — treat everything as pending */ }

        for (const file of files) {
            if (applied.has(file)) {
                console.log(`⏭️  Skipping already-applied migration: ${file}`);
                continue;
            }
            const renewed = await client.query(RENEW_SQL, [holder, leaseMs]);
            if (renewed.rowCount === 0) {
                console.error('[Migrations] lost migration lease — stopping');
                return;
            }
            const sql = fs.readFileSync(path.join(migrationsDir, file), 'utf8');
            try {
                await client.query(sql);
                console.log(`✅ Migration applied: ${file}`);
                await client.query(
                    `INSERT INTO schema_migrations_log (filename, status) VALUES ($1, 'success')`,
                    [file]
                ).catch(() => {}); // log table may not exist yet on the very first-ever run — degrade silently
            } catch (err) {
                console.error(`❌ Migration failed: ${file} — ${err.message}`);
                // Clears an aborted explicit BEGIN so later statements on this
                // session work; a harmless no-op warning otherwise.
                await client.query('ROLLBACK').catch(() => {});
                // TODO: Sentry.captureMessage once observability lands
                await client.query(
                    `INSERT INTO schema_migrations_log (filename, status, error_message) VALUES ($1, 'failed', $2)`,
                    [file, err.message]
                ).catch(() => {});
            }
        }
    } finally {
        if (acquired) {
            try {
                await client.query(RELEASE_SQL, [holder]);
            } catch (err) {
                console.error('[Migrations] Failed to release migration lease:', err.message);
            }
        }
        // Always destroy the connection so migration-file session state (SET,
        // etc.) never reaches app traffic.
        client.release(true);
    }
}

module.exports = { runMigrations, LEASE_ID };
