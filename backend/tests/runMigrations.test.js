const fs = require('fs');
const os = require('os');
const path = require('path');
const { runMigrations, MIGRATION_LOCK_KEY } = require('../src/db/runMigrations');

function makeClient({ applied = [], failOn = null, appliedReadThrows = false, unlockThrows = false, lockResults = [true], lockThrows = false } = {}) {
    let lockCall = 0;
    const calls = [];
    const client = {
        calls,
        query: jest.fn(async (sql, params) => {
            calls.push({ sql, params });
            if (/pg_try_advisory_lock/.test(sql)) {
                if (lockThrows) throw new Error('lock boom');
                const v = lockResults[Math.min(lockCall++, lockResults.length - 1)];
                return { rows: [{ locked: v }] };
            }
            if (/pg_advisory_unlock/.test(sql)) {
                if (unlockThrows) throw new Error('unlock boom');
                return { rows: [] };
            }
            if (/FROM schema_migrations_log/.test(sql)) {
                if (appliedReadThrows) throw new Error('relation does not exist');
                return { rows: applied.map(filename => ({ filename })) };
            }
            if (failOn && sql.includes(failOn)) throw new Error('migration boom');
            return { rows: [] };
        }),
        release: jest.fn(),
    };
    return client;
}

describe('runMigrations', () => {
    let dir;
    let pool;
    let client;

    const setup = (opts) => {
        client = makeClient(opts);
        pool = { connect: jest.fn(async () => client), query: jest.fn() };
    };

    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mig-'));
        fs.writeFileSync(path.join(dir, '003_c.sql'), '-- SQL_C');
        fs.writeFileSync(path.join(dir, '001_a.sql'), '-- SQL_A');
        fs.writeFileSync(path.join(dir, '002_b.sql'), '-- SQL_B');
        fs.writeFileSync(path.join(dir, 'README.md'), 'not sql');
        jest.spyOn(console, 'log').mockImplementation(() => {});
        jest.spyOn(console, 'error').mockImplementation(() => {});
    });

    afterEach(() => {
        jest.restoreAllMocks();
        fs.rmSync(dir, { recursive: true, force: true });
    });

    const sqls = () => client.calls.map(c => c.sql);
    const executed = () => sqls().filter(s => s.startsWith('-- SQL_'));

    test('exports an integer lock key', () => {
        expect(Number.isInteger(MIGRATION_LOCK_KEY)).toBe(true);
    });

    test('takes the advisory lock first, before reading the applied set', async () => {
        setup();
        await runMigrations(pool, dir);
        expect(client.calls[0].sql).toMatch(/pg_try_advisory_lock/);
        expect(client.calls[0].params).toEqual([MIGRATION_LOCK_KEY]);
        const lockIdx = 0;
        const readIdx = sqls().findIndex(s => /FROM schema_migrations_log/.test(s));
        expect(readIdx).toBeGreaterThan(lockIdx);
        expect(pool.query).not.toHaveBeenCalled();
    });

    test('skips applied files and does not execute them', async () => {
        setup({ applied: ['001_a.sql', '002_b.sql'] });
        await runMigrations(pool, dir);
        expect(executed()).toEqual(['-- SQL_C']);
    });

    test('runs pending files in sorted order on the client', async () => {
        setup();
        await runMigrations(pool, dir);
        expect(executed()).toEqual(['-- SQL_A', '-- SQL_B', '-- SQL_C']);
        expect(pool.query).not.toHaveBeenCalled();
    });

    test('inserts a success row per applied file', async () => {
        setup();
        await runMigrations(pool, dir);
        const inserts = client.calls.filter(c => /INSERT INTO schema_migrations_log/.test(c.sql) && /'success'/.test(c.sql));
        expect(inserts.map(c => c.params)).toEqual([['001_a.sql'], ['002_b.sql'], ['003_c.sql']]);
    });

    test('a failing migration logs a failed row and later files still run', async () => {
        setup({ failOn: 'SQL_B' });
        await runMigrations(pool, dir);
        const failed = client.calls.filter(c => /'failed'/.test(c.sql));
        expect(failed).toHaveLength(1);
        expect(failed[0].params).toEqual(['002_b.sql', 'migration boom']);
        expect(executed()).toEqual(['-- SQL_A', '-- SQL_B', '-- SQL_C']);
        expect(client.release).toHaveBeenCalledTimes(1);
        expect(client.release).toHaveBeenCalledWith(true);
    });

    test('unlocks and releases even when the applied-set read throws', async () => {
        setup({ appliedReadThrows: true });
        await runMigrations(pool, dir);
        expect(executed()).toEqual(['-- SQL_A', '-- SQL_B', '-- SQL_C']);
        const last = client.calls[client.calls.length - 1];
        expect(last.sql).toMatch(/pg_advisory_unlock/);
        expect(last.params).toEqual([MIGRATION_LOCK_KEY]);
        expect(client.release).toHaveBeenCalledTimes(1);
        expect(client.release).toHaveBeenCalledWith(true);
    });

    test('unlocks and releases when a migration throws', async () => {
        setup({ failOn: 'SQL_A' });
        await runMigrations(pool, dir);
        expect(sqls().some(s => /pg_advisory_unlock/.test(s))).toBe(true);
        expect(client.release).toHaveBeenCalledTimes(1);
        expect(client.release).toHaveBeenCalledWith(true);
    });

    test('unlock failure destroys the connection via release(true)', async () => {
        setup({ unlockThrows: true });
        await expect(runMigrations(pool, dir)).resolves.toBeUndefined();
        expect(client.release).toHaveBeenCalledTimes(1);
        expect(client.release).toHaveBeenCalledWith(true);
    });

    test('ignores non-.sql files', async () => {
        setup();
        await runMigrations(pool, dir);
        expect(sqls().some(s => s.includes('not sql'))).toBe(false);
        expect(executed()).toHaveLength(3);
    });

    test('releases with true on the plain success path', async () => {
        setup();
        await runMigrations(pool, dir);
        expect(client.release).toHaveBeenCalledTimes(1);
        expect(client.release).toHaveBeenCalledWith(true);
    });

    test('issues ROLLBACK after a failing file, before the failed-row insert', async () => {
        setup({ failOn: 'SQL_B' });
        await runMigrations(pool, dir);
        const all = sqls();
        const failIdx = all.indexOf('-- SQL_B');
        const rollbackIdx = all.indexOf('ROLLBACK');
        const failedInsertIdx = all.findIndex(q => /'failed'/.test(q));
        expect(rollbackIdx).toBeGreaterThan(failIdx);
        expect(failedInsertIdx).toBeGreaterThan(rollbackIdx);
        expect(executed()).toEqual(['-- SQL_A', '-- SQL_B', '-- SQL_C']);
    });

    test('waits and retries when the lock is held, logging the wait once', async () => {
        setup({ lockResults: [false, false, true] });
        const sleep = jest.fn(async () => {});
        await runMigrations(pool, dir, { pollMs: 10, maxWaitMs: 1000, sleep });
        expect(sleep).toHaveBeenCalledTimes(2);
        expect(sleep).toHaveBeenCalledWith(10);
        const waitLogs = console.log.mock.calls.filter(c => /waiting for migration lock/.test(c[0]));
        expect(waitLogs).toHaveLength(1);
        expect(executed()).toEqual(['-- SQL_A', '-- SQL_B', '-- SQL_C']);
        expect(sqls().some(q => /pg_advisory_unlock/.test(q))).toBe(true);
    });

    test('gives up after maxWaitMs without running anything or unlocking', async () => {
        setup({ lockResults: [false] });
        const sleep = jest.fn(async () => {});
        await expect(runMigrations(pool, dir, { pollMs: 10, maxWaitMs: 30, sleep })).resolves.toBeUndefined();
        expect(executed()).toEqual([]);
        expect(sqls().some(q => /pg_advisory_unlock/.test(q))).toBe(false);
        expect(console.error.mock.calls.some(c => /gave up waiting for migration lock/.test(c[0]))).toBe(true);
        expect(client.release).toHaveBeenCalledTimes(1);
        expect(client.release).toHaveBeenCalledWith(true);
    });

    test('rejects when pool.connect() rejects', async () => {
        pool = { connect: jest.fn().mockRejectedValue(new Error('no conn')) };
        await expect(runMigrations(pool, dir)).rejects.toThrow('no conn');
    });

    test('rejects without unlocking when the try-lock query throws', async () => {
        setup({ lockThrows: true });
        await expect(runMigrations(pool, dir)).rejects.toThrow('lock boom');
        expect(sqls().some(q => /pg_advisory_unlock/.test(q))).toBe(false);
        expect(client.release).toHaveBeenCalledTimes(1);
        expect(client.release).toHaveBeenCalledWith(true);
    });
});

describe('pool max parsing', () => {
    const maxFor = (val) => {
        const old = process.env.PG_POOL_MAX;
        if (val === undefined) delete process.env.PG_POOL_MAX; else process.env.PG_POOL_MAX = val;
        let max;
        jest.isolateModules(() => { max = require('../src/db/pool').options.max; });
        if (old === undefined) delete process.env.PG_POOL_MAX; else process.env.PG_POOL_MAX = old;
        return max;
    };
    test('defaults to 10, honours >=2, rejects junk and <2', () => {
        expect(maxFor(undefined)).toBe(10);
        expect(maxFor('5')).toBe(5);
        expect(maxFor('1')).toBe(10);
        expect(maxFor('abc')).toBe(10);
    });
});
