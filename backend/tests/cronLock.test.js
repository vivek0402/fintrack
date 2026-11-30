const fs = require('fs');
const path = require('path');
const os = require('os');
const { claimCronRun, runExclusive, pruneCronRuns, setCronReadiness } = require('../src/utils/cronLock');

const poolReturning = (rows) => ({ query: jest.fn(async () => ({ rows })) });

describe('claimCronRun', () => {
    test('true when the insert returns a row', async () => {
        const pool = poolReturning([{ job_name: 'j' }]);
        await expect(claimCronRun(pool, 'j')).resolves.toBe(true);
    });

    test('false when the conflict swallowed the insert', async () => {
        const pool = poolReturning([]);
        await expect(claimCronRun(pool, 'j')).resolves.toBe(false);
    });

    test('uses one parameterized INSERT ... ON CONFLICT DO NOTHING RETURNING', async () => {
        const pool = poolReturning([]);
        await claimCronRun(pool, 'j');
        expect(pool.query).toHaveBeenCalledTimes(1);
        const [sql, params] = pool.query.mock.calls[0];
        expect(sql).toMatch(/INSERT INTO cron_runs/i);
        expect(sql).toMatch(/ON CONFLICT DO NOTHING/i);
        expect(sql).toMatch(/RETURNING job_name/i);
        expect(params).toHaveLength(3);
        expect(params[0]).toBe('j');
    });

    test('slot is floored to the minute (UTC) and stable within a minute', async () => {
        const pool = poolReturning([]);
        await claimCronRun(pool, 'j', new Date('2026-01-01T10:20:05.123Z'));
        await claimCronRun(pool, 'j', new Date('2026-01-01T10:20:59.999Z'));
        const s1 = new Date(pool.query.mock.calls[0][1][1]);
        const s2 = new Date(pool.query.mock.calls[1][1][1]);
        expect(s1.getTime()).toBe(s2.getTime());
        expect(s1.getUTCSeconds()).toBe(0);
        expect(s1.getUTCMilliseconds()).toBe(0);
        expect(s1.toISOString()).toBe('2026-01-01T10:20:00.000Z');
    });

    test('instance id is host:pid', async () => {
        const pool = poolReturning([]);
        await claimCronRun(pool, 'j');
        const inst = pool.query.mock.calls[0][1][2];
        expect(inst).toBe(`${process.env.RENDER_INSTANCE_ID || os.hostname()}:${process.pid}`);
    });
});

describe('runExclusive', () => {
    test('runs fn only when claimed', async () => {
        const fn = jest.fn(async () => {});
        await runExclusive(poolReturning([{ job_name: 'j' }]), 'j', fn)();
        expect(fn).toHaveBeenCalledTimes(1);

        const fn2 = jest.fn(async () => {});
        await runExclusive(poolReturning([]), 'j', fn2)();
        expect(fn2).not.toHaveBeenCalled();
    });

    test('fails closed when the claim query throws', async () => {
        const pool = { query: jest.fn(async () => { throw new Error('db down'); }) };
        const fn = jest.fn();
        const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
        const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
        await expect(runExclusive(pool, 'j', fn, { sleep: async () => {} })()).resolves.toBeUndefined();
        expect(fn).not.toHaveBeenCalled();
        const logged = [...spy.mock.calls, ...logSpy.mock.calls].flat().join(' ');
        expect(logged).toContain('[CronLock] claim failed for j: db down');
        spy.mockRestore();
        logSpy.mockRestore();
    });
});

describe('runExclusive hardening', () => {
    afterEach(() => { setCronReadiness(Promise.resolve()); jest.restoreAllMocks(); });
    const ok = () => poolReturning([{ job_name: 'j' }]);

    test('rejection from fn propagates', async () => {
        await expect(runExclusive(ok(), 'j', async () => { throw new Error('boom'); })()).rejects.toThrow('boom');
    });

    test('uses ctx.date for the slot', async () => {
        const pool = ok();
        await runExclusive(pool, 'j', async () => {})({ date: new Date('2026-03-04T05:06:07.800Z') });
        expect(new Date(pool.query.mock.calls[0][1][1]).toISOString()).toBe('2026-03-04T05:06:00.000Z');
    });

    test('waits for readiness before claiming', async () => {
        let release;
        setCronReadiness(new Promise((r) => { release = r; }));
        const pool = ok();
        const p = runExclusive(pool, 'j', async () => {})();
        await new Promise((r) => setImmediate(r));
        expect(pool.query).not.toHaveBeenCalled();
        release();
        await p;
        expect(pool.query).toHaveBeenCalledTimes(1);
    });

    test('retries a transient claim error then runs fn', async () => {
        const pool = { query: jest.fn().mockRejectedValueOnce(new Error('blip')).mockResolvedValue({ rows: [{ job_name: 'j' }] }) };
        const sleep = jest.fn(async () => {});
        const fn = jest.fn(async () => {});
        await runExclusive(pool, 'j', fn, { sleep })();
        expect(sleep).toHaveBeenCalledWith(500);
        expect(fn).toHaveBeenCalledTimes(1);
        expect(pool.query.mock.calls[0][1][1]).toEqual(pool.query.mock.calls[1][1][1]);
    });

    test('three failures fail closed with error logged', async () => {
        const pool = { query: jest.fn(async () => { throw new Error('down'); }) };
        const sleep = jest.fn(async () => {});
        const fn = jest.fn();
        const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
        await runExclusive(pool, 'j', fn, { sleep })();
        expect(pool.query).toHaveBeenCalledTimes(3);
        expect(sleep.mock.calls.map((c) => c[0])).toEqual([500, 2000]);
        expect(fn).not.toHaveBeenCalled();
        expect(spy.mock.calls.flat().join(' ')).toContain('[CronLock] claim failed for j: down');
    });
});

describe('pruneCronRuns', () => {
    test('passes days as a bind parameter (default 14)', async () => {
        const pool = poolReturning([]);
        await pruneCronRuns(pool);
        await pruneCronRuns(pool, 3);
        expect(pool.query.mock.calls[0][0]).toMatch(/DELETE FROM cron_runs WHERE claimed_at < NOW\(\) - make_interval\(days => \$1\)/);
        expect(pool.query.mock.calls[0][1]).toEqual([14]);
        expect(pool.query.mock.calls[1][1]).toEqual([3]);
    });
});

describe('src/index.js cron wiring', () => {
    const src = fs.readFileSync(path.join(__dirname, '../src/index.js'), 'utf8');
    const calls = [...src.matchAll(/cron\.schedule\(\s*(?:'[^']*'|"[^"]*")\s*,\s*([^\n]*)/g)];

    test('every cron.schedule callback is wrapped in runExclusive', () => {
        const total = (src.match(/cron\.schedule\(/g) || []).length;
        expect(total).toBeGreaterThan(0);
        expect(calls).toHaveLength(total);
        for (const m of calls) expect(m[1]).toMatch(/^runExclusive\(pool, '/);
    });

    test('job names are unique', () => {
        const names = calls.map((m) => m[1].match(/^runExclusive\(pool, '([^']+)'/)[1]);
        expect(new Set(names).size).toBe(names.length);
    });
});
