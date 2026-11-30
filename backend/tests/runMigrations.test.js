const fs = require('fs');
const os = require('os');
const path = require('path');
const { runMigrations, MIGRATION_LOCK_KEY } = require('../src/db/runMigrations');

function makeClient({ applied = [], failOn = null, appliedReadThrows = false, unlockThrows = false } = {}) {
    const calls = [];
    const client = {
        calls,
        query: jest.fn(async (sql, params) => {
            calls.push({ sql, params });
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
        expect(client.calls[0].sql).toMatch(/pg_advisory_lock/);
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
        expect(client.release).toHaveBeenCalledWith();
    });

    test('unlocks and releases even when the applied-set read throws', async () => {
        setup({ appliedReadThrows: true });
        await runMigrations(pool, dir);
        expect(executed()).toEqual(['-- SQL_A', '-- SQL_B', '-- SQL_C']);
        const last = client.calls[client.calls.length - 1];
        expect(last.sql).toMatch(/pg_advisory_unlock/);
        expect(last.params).toEqual([MIGRATION_LOCK_KEY]);
        expect(client.release).toHaveBeenCalledTimes(1);
        expect(client.release.mock.calls[0][0]).toBeFalsy();
    });

    test('unlocks and releases when a migration throws', async () => {
        setup({ failOn: 'SQL_A' });
        await runMigrations(pool, dir);
        expect(sqls().some(s => /pg_advisory_unlock/.test(s))).toBe(true);
        expect(client.release).toHaveBeenCalledTimes(1);
    });

    test('unlock failure destroys the connection via release(true)', async () => {
        setup({ unlockThrows: true });
        await expect(runMigrations(pool, dir)).resolves.toBeUndefined();
        expect(client.release).toHaveBeenCalledWith(true);
    });

    test('ignores non-.sql files', async () => {
        setup();
        await runMigrations(pool, dir);
        expect(sqls().some(s => s.includes('not sql'))).toBe(false);
        expect(executed()).toHaveLength(3);
    });
});
