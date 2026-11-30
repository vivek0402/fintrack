-- One row per (job, minute) tick; the instance that inserts it runs the job.
CREATE TABLE IF NOT EXISTS cron_runs (
    job_name   TEXT        NOT NULL,
    slot       TIMESTAMPTZ NOT NULL,
    instance   TEXT,
    claimed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (job_name, slot)
);
