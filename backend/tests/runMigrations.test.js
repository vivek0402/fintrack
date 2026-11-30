const fs = require('fs');
const os = require('os');
const path = require('path');
const { runMigrations } = require('../src/db/runMigrations');

function makeClient({ applied = [], failOn = null, appliedReadThrows = false, releaseThrows = false, lockResults = [true], lockThrows = false, createError = null, renewResults = null } = {}) {
    let lockCall = 0;
    let renewCall = 0;
    const calls = [];
    const client = {
        calls,
        query: jest.fn(async (sql, params) => {
            calls.push({ sql, params });
            if (/CREATE TABLE IF NOT EXISTS migration_lease/.test(sql)) {
                if (createError) throw createError;
                return { rows: [] };
            }
            if (/INSERT INTO migration_lease/.test(sql)) {
                if (lockThrows) throw new Error('lock boom');
                const v = lockResults[Math.min(lockCall++, lockResults.length - 1)];
                return { rows: v ? [{ holder: params[0] }] : [] };
            }
            if (/UPDATE migration_lease/.test(sql)) {
                const v = renewResults ? renewResults[Math.min(renewCall++, renewResults.length - 1)] : 1;
                return { rows: [], rowCount: v };
            }
            if (/DELETE FROM migration_lease/.test(sql)) {
                if (releaseThrows) throw new Error('delete boom');
                return { rows: [], rowCount: 1 };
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
    const callsMatching = (re) => client.calls.filter(c => re.test(c.sql));
    const expectReleasedDestroyed = () => {
        expect(client.release).toHaveBeenCalledTimes(1);
        expect(client.release).toHaveBeenCalledWith(true);
    };

    test('bootstraps the lease table, then acquires, before reading the applied set', async () => {
        setup();
        await runMigrations(pool, dir);
        expect(client.calls[0].sql).toMatch(/CREATE TABLE IF NOT EXISTS migration_lease/);
        expect(client.calls[1].sql).toMatch(/INSERT INTO migration_lease/);
        const readIdx = sqls().findIndex(s => /FROM schema_migrations_log/.test(s));
        expect(readIdx).toBeGreaterThan(1);
        expect(pool.query).not.toHaveBeenCalled();
    });

    test('bootstrap tolerates 23505 and 42P07 races', async () => {
        for (const code of ['23505', '42P07']) {
            setup({ createError: Object.assign(new Error('race'), { code }) });
            await runMigrations(pool, dir);
            expect(executed()).toEqual(['-- SQL_A', '-- SQL_B', '-- SQL_C']);
        }
    });

    test('bootstrap rethrows other errors, without releasing a lease it never took', async () => {
        setup({ createError: Object.assign(new Error('perm denied'), { code: '42501' }) });
        await expect(runMigrations(pool, dir)).rejects.toThrow('perm denied');
        expect(callsMatching(/DELETE FROM migration_lease/)).toHaveLength(0);
        expectReleasedDestroyed();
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
        const inserts = callsMatching(/INSERT INTO schema_migrations_log/).filter(c => /'success'/.test(c.sql));
        expect(inserts.map(c => c.params)).toEqual([['001_a.sql'], ['002_b.sql'], ['003_c.sql']]);
    });

    test('renews the lease before each pending file only', async () => {
        setup({ applied: ['001_a.sql'] });
        await runMigrations(pool, dir, { leaseMs: 1234 });
        const all = sqls();
        const renewIdxs = all.map((q, i) => (/UPDATE migration_lease/.test(q) ? i : -1)).filter(i => i >= 0);
        expect(renewIdxs).toHaveLength(2);
        expect(all[renewIdxs[0] + 1]).toBe('-- SQL_B');
        expect(all[renewIdxs[1] + 1]).toBe('-- SQL_C');
        expect(callsMatching(/UPDATE migration_lease/)[0].params[1]).toBe(1234);
    });

    test('lost lease stops running further files and logs', async () => {
        setup({ renewResults: [1, 0] });
        await runMigrations(pool, dir);
        expect(executed()).toEqual(['-- SQL_A']);
        expect(console.error.mock.calls.some(c => /lost migration lease/.test(c[0]))).toBe(true);
        expect(callsMatching(/DELETE FROM migration_lease/)).toHaveLength(1);
        expectReleasedDestroyed();
    });

    test('uses the same holder for acquire, renew and release', async () => {
        setup();
        await runMigrations(pool, dir);
        const holder = callsMatching(/INSERT INTO migration_lease/)[0].params[0];
        expect(typeof holder).toBe('string');
        expect(holder).toContain(`:${process.pid}:`);
        for (const c of callsMatching(/UPDATE migration_lease/)) expect(c.params[0]).toBe(holder);
        expect(callsMatching(/DELETE FROM migration_lease/)[0].params).toEqual([holder]);
    });

    test('a failing migration logs a failed row and later files still run', async () => {
        setup({ failOn: 'SQL_B' });
        await runMigrations(pool, dir);
        const failed = callsMatching(/'failed'/);
        expect(failed).toHaveLength(1);
        expect(failed[0].params).toEqual(['002_b.sql', 'migration boom']);
        expect(executed()).toEqual(['-- SQL_A', '-- SQL_B', '-- SQL_C']);
        expectReleasedDestroyed();
    });

    test('releases the lease even when the applied-set read throws', async () => {
        setup({ appliedReadThrows: true });
        await runMigrations(pool, dir);
        expect(executed()).toEqual(['-- SQL_A', '-- SQL_B', '-- SQL_C']);
        const last = client.calls[client.calls.length - 1];
        expect(last.sql).toMatch(/DELETE FROM migration_lease/);
        expectReleasedDestroyed();
    });

    test('releases the lease when a migration throws', async () => {
        setup({ failOn: 'SQL_A' });
        await runMigrations(pool, dir);
        expect(callsMatching(/DELETE FROM migration_lease/)).toHaveLength(1);
        expectReleasedDestroyed();
    });

    test('lease release failure is logged, does not throw, and still release(true)', async () => {
        setup({ releaseThrows: true });
        await expect(runMigrations(pool, dir)).resolves.toBeUndefined();
        expect(console.error.mock.calls.some(c => /Failed to release migration lease/.test(c[0]))).toBe(true);
        expectReleasedDestroyed();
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
        expectReleasedDestroyed();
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

    test('waits and retries when the lease is held, logging the wait once', async () => {
        setup({ lockResults: [false, false, true] });
        const sleep = jest.fn(async () => {});
        await runMigrations(pool, dir, { pollMs: 10, maxWaitMs: 1000, sleep });
        expect(sleep).toHaveBeenCalledTimes(2);
        expect(sleep).toHaveBeenCalledWith(10);
        const waitLogs = console.log.mock.calls.filter(c => /waiting for migration lease/.test(c[0]));
        expect(waitLogs).toHaveLength(1);
        expect(waitLogs[0][0]).toMatch(/expires after/);
        expect(executed()).toEqual(['-- SQL_A', '-- SQL_B', '-- SQL_C']);
        expect(callsMatching(/DELETE FROM migration_lease/)).toHaveLength(1);
    });

    test('gives up after maxWaitMs without running anything or releasing a lease', async () => {
        setup({ lockResults: [false] });
        const sleep = jest.fn(async () => {});
        await expect(runMigrations(pool, dir, { pollMs: 10, maxWaitMs: 30, sleep })).resolves.toBeUndefined();
        expect(executed()).toEqual([]);
        expect(callsMatching(/DELETE FROM migration_lease/)).toHaveLength(0);
        expect(console.error.mock.calls.some(c => /gave up waiting for migration lease/.test(c[0]) && /expires after/.test(c[0]))).toBe(true);
        expectReleasedDestroyed();
    });

    test('rejects when pool.connect() rejects', async () => {
        pool = { connect: jest.fn().mockRejectedValue(new Error('no conn')) };
        await expect(runMigrations(pool, dir)).rejects.toThrow('no conn');
    });

    test('rejects without releasing a lease when the acquire query throws', async () => {
        setup({ lockThrows: true });
        await expect(runMigrations(pool, dir)).rejects.toThrow('lock boom');
        expect(callsMatching(/DELETE FROM migration_lease/)).toHaveLength(0);
        expectReleasedDestroyed();
    });
});

describe('pool max parsing', () => {
    const maxFor = (val) => {
        const old = process.env.PG_POOL_MAX;
        process.env.PG_POOL_MAX = val === undefined ? '' : val;
        let max;
        jest.isolateModules(() => { max = require('../src/db/pool').options.max; });
        if (old === undefined) delete process.env.PG_POOL_MAX; else process.env.PG_POOL_MAX = old;
        return max;
    };
    test('defaults to 10, honours >=2, clamps <2 to 2, rejects junk', () => {
        expect(maxFor(undefined)).toBe(10);
        expect(maxFor('')).toBe(10);
        expect(maxFor('5')).toBe(5);
        expect(maxFor('1')).toBe(2);
        expect(maxFor('0')).toBe(2);
        expect(maxFor('abc')).toBe(10);
    });
});
