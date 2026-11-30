const fs = require('fs');
const path = require('path');

// Arbitrary fixed key for the migration advisory lock. Every instance must use
// the same value so they serialize against each other.
const MIGRATION_LOCK_KEY = 724001;

// Runs pending *.sql migrations, serialized across instances with a Postgres
// session advisory lock. NOTE: session advisory locks need a session-mode
// connection (Supabase session pooler or direct, port 5432), NOT the
// transaction pooler (6543), where the lock would not stay on one connection.
const defaultSleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

async function runMigrations(pool, migrationsDir, { pollMs = 2000, maxWaitMs = 10 * 60 * 1000, sleep = defaultSleep } = {}) {
    const files = fs.readdirSync(migrationsDir).filter(f => f.endsWith('.sql')).sort();

    const client = await pool.connect();
    let locked = false;
    try {
        // Poll with pg_try_advisory_lock so the wait is bounded: if another
        // instance is migrating we wait for it, but never forever.
        let waited = 0;
        let warned = false;
        for (;;) {
            const { rows } = await client.query('SELECT pg_try_advisory_lock($1) AS locked', [MIGRATION_LOCK_KEY]);
            if (rows[0] && rows[0].locked) { locked = true; break; }
            if (!warned) {
                console.log('[Migrations] waiting for migration lock (another instance is migrating)…');
                warned = true;
            }
            if (waited >= maxWaitMs) {
                // Don't throw/exit: another instance is presumably migrating, and
                // exiting would just crash-loop this one.
                console.error(`[Migrations] gave up waiting for migration lock after ${Math.round(waited / 1000)}s — skipping migrations on this instance`);
                return;
            }
            await sleep(pollMs);
            waited += pollMs;
        }

        // Read the applied set only AFTER taking the lock, so an instance that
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
        if (locked) {
            try {
                await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_KEY]);
            } catch (err) {
                console.error('[Migrations] Failed to release advisory lock:', err.message);
            }
        }
        // Always destroy the connection: it guarantees the session lock is
        // dropped and keeps migration-file session state (SET, etc.) away from
        // app traffic.
        client.release(true);
    }
}

module.exports = { runMigrations, MIGRATION_LOCK_KEY };
