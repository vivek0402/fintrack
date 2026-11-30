const fs = require('fs');
const path = require('path');

// Arbitrary fixed key for the migration advisory lock. Every instance must use
// the same value so they serialize against each other.
const MIGRATION_LOCK_KEY = 724001;

// Runs pending *.sql migrations, serialized across instances with a Postgres
// session advisory lock. NOTE: session advisory locks need a session-mode
// connection (Supabase session pooler or direct, port 5432), NOT the
// transaction pooler (6543), where the lock would not stay on one connection.
async function runMigrations(pool, migrationsDir) {
    const files = fs.readdirSync(migrationsDir).filter(f => f.endsWith('.sql')).sort();

    const client = await pool.connect();
    let unlockFailed = false;
    let locked = false;
    try {
        // Blocks until any other booting instance has finished its migrations.
        await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_KEY]);
        locked = true;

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
                unlockFailed = true;
                console.error('[Migrations] Failed to release advisory lock:', err.message);
            }
        }
        // Destroying the connection guarantees the session lock is dropped.
        if (unlockFailed) client.release(true);
        else client.release();
    }
}

module.exports = { runMigrations, MIGRATION_LOCK_KEY };
