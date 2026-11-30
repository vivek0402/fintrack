const os = require('os');

// Lets N instances share one cron schedule: each tick is claimed by inserting
// (job_name, minute-slot) into cron_runs; only the instance whose insert wins runs it.

function instanceId() {
    return `${process.env.RENDER_INSTANCE_ID || os.hostname()}:${process.pid}`;
}

function floorToMinute(date) {
    const d = new Date(date.getTime());
    d.setUTCSeconds(0, 0);
    return d;
}

async function claimCronRun(pool, jobName, now = new Date()) {
    const { rows } = await pool.query(
        `INSERT INTO cron_runs (job_name, slot, instance)
         VALUES ($1, $2, $3)
         ON CONFLICT DO NOTHING
         RETURNING job_name`,
        [jobName, floorToMinute(now), instanceId()]
    );
    return rows.length > 0;
}

function runExclusive(pool, jobName, fn) {
    return async () => {
        let claimed;
        try {
            claimed = await claimCronRun(pool, jobName);
        } catch (err) {
            console.error(`[CronLock] claim failed for ${jobName}: ${err.message}`);
            return;
        }
        if (!claimed) {
            console.log(`[CronLock] ${jobName}: another instance claimed this tick`);
            return;
        }
        await fn();
    };
}

async function pruneCronRuns(pool, days = 14) {
    await pool.query(
        'DELETE FROM cron_runs WHERE claimed_at < NOW() - make_interval(days => $1)',
        [days]
    );
}

module.exports = { claimCronRun, runExclusive, pruneCronRuns };
