const os = require('os');

// Lets N instances share one cron schedule: each tick is claimed by inserting
// NOTE: per-tick dedup, not a mutex: a run outlasting its interval can overlap the
// next tick on another instance.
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

let readiness = Promise.resolve();
// Claims wait on this (e.g. migrations) so a fresh DB has cron_runs before first claim.
function setCronReadiness(promise) {
    readiness = Promise.resolve(promise);
}

const RETRY_DELAYS_MS = [500, 2000];
const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function claimWithRetry(pool, jobName, at, sleep) {
    const slotTime = floorToMinute(at); // fixed before retries so they are idempotent
    for (let attempt = 0; ; attempt++) {
        try {
            return await claimCronRun(pool, jobName, slotTime);
        } catch (err) {
            if (attempt >= RETRY_DELAYS_MS.length) throw err;
            await sleep(RETRY_DELAYS_MS[attempt]);
        }
    }
}

function runExclusive(pool, jobName, fn, opts = {}) {
    const sleep = opts.sleep || defaultSleep;
    return async (ctx) => {
        const at = ctx && ctx.date instanceof Date ? ctx.date : new Date();
        let claimed;
        try {
            await readiness;
            claimed = await claimWithRetry(pool, jobName, at, sleep);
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
    const res = await pool.query(
        'DELETE FROM cron_runs WHERE claimed_at < NOW() - make_interval(days => $1)',
        [days]
    );
    return res && res.rowCount;
}

module.exports = { setCronReadiness, claimCronRun, runExclusive, pruneCronRuns };
