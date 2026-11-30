const express = require('express');
const request = require('supertest');
const { rateLimit } = require('express-rate-limit');
const { PgRateLimitStore, pruneRateLimitHits } = require('../src/middleware/pgRateLimitStore');

describe('PgRateLimitStore', () => {
    test('constructor requires pool and prefix', () => {
        expect(() => new PgRateLimitStore({ prefix: 'a' })).toThrow();
        expect(() => new PgRateLimitStore({ pool: {} })).toThrow();
        expect(() => new PgRateLimitStore()).toThrow();
        expect(new PgRateLimitStore({ pool: {}, prefix: 'a' }).localKeys).toBe(false);
    });

    test('increment prefixes the key, passes window ms, returns number and Date', async () => {
        const reset = new Date('2030-01-01T00:00:00Z');
        const pool = { query: jest.fn().mockResolvedValue({ rows: [{ hits: 3, reset_at: reset }] }) };
        const store = new PgRateLimitStore({ pool, prefix: 'otp' });
        store.init({ windowMs: 600000 });
        const res = await store.increment('1.2.3.4');
        expect(res).toEqual({ totalHits: 3, resetTime: reset });
        const [sql, params] = pool.query.mock.calls[0];
        expect(sql).toMatch(/ON CONFLICT \(key\)/);
        expect(params).toEqual(['otp:1.2.3.4', 600000]);
    });

    test('increment coerces string hits to number and string reset_at to Date', async () => {
        const pool = { query: jest.fn().mockResolvedValue({ rows: [{ hits: '2', reset_at: '2030-01-01T00:00:00Z' }] }) };
        const store = new PgRateLimitStore({ pool, prefix: 'x' });
        store.init({ windowMs: 1000 });
        const res = await store.increment('k');
        expect(res.totalHits).toBe(2);
        expect(res.resetTime).toBeInstanceOf(Date);
    });

    test('decrement and resetKey use the prefixed key', async () => {
        const pool = { query: jest.fn().mockResolvedValue({ rows: [] }) };
        const store = new PgRateLimitStore({ pool, prefix: 'ai' });
        await store.decrement('u');
        await store.resetKey('u');
        expect(pool.query.mock.calls[0][0]).toMatch(/GREATEST\(hits - 1, 0\)/);
        expect(pool.query.mock.calls[0][1]).toEqual(['ai:u']);
        expect(pool.query.mock.calls[1][0]).toMatch(/DELETE FROM rate_limit_hits/);
        expect(pool.query.mock.calls[1][1]).toEqual(['ai:u']);
    });

    test('decrement and resetKey resolve and log when the pool rejects', async () => {
        const pool = { query: jest.fn().mockRejectedValue(new Error('boom')) };
        const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        const store = new PgRateLimitStore({ pool, prefix: 'p' });
        await expect(store.decrement('k')).resolves.toBeUndefined();
        await expect(store.resetKey('k')).resolves.toBeUndefined();
        expect(errSpy).toHaveBeenCalledWith('[RateLimitStore] decrement failed:', 'boom');
        expect(errSpy).toHaveBeenCalledWith('[RateLimitStore] resetKey failed:', 'boom');
        errSpy.mockRestore();
    });

    test('pruneRateLimitHits returns rowCount', async () => {
        const pool = { query: jest.fn().mockResolvedValue({ rowCount: 4 }) };
        await expect(pruneRateLimitHits(pool)).resolves.toBe(4);
        expect(pool.query.mock.calls[0][0]).toMatch(/DELETE FROM rate_limit_hits WHERE reset_at < NOW\(\)/);
    });
});

describe('PgRateLimitStore with express-rate-limit', () => {
    function fakePool() {
        const rows = new Map();
        return {
            query: jest.fn(async (sql, [key, windowMs]) => {
                const now = Date.now();
                const row = rows.get(key);
                if (/^\s*UPDATE/i.test(sql)) {
                    if (row && row.reset_at.getTime() > now) row.hits = Math.max(row.hits - 1, 0);
                    return { rows: [] };
                }
                if (/^\s*DELETE/i.test(sql)) {
                    rows.delete(key);
                    return { rows: [] };
                }
                if (!row || row.reset_at.getTime() <= now) {
                    rows.set(key, { hits: 1, reset_at: new Date(now + windowMs) });
                } else {
                    row.hits += 1;
                }
                return { rows: [{ ...rows.get(key) }] };
            }),
        };
    }

    function makeApp(pool, extra = {}) {
        const app = express();
        app.use(rateLimit({
            windowMs: 60000,
            limit: 2,
            store: new PgRateLimitStore({ pool, prefix: 't' }),
            ...extra,
        }));
        app.get('/', (req, res) => res.json({ ok: true }));
        return app;
    }

    test('blocks the third request', async () => {
        const app = makeApp(fakePool());
        expect((await request(app).get('/')).status).toBe(200);
        expect((await request(app).get('/')).status).toBe(200);
        expect((await request(app).get('/')).status).toBe(429);
    });

    test('skipSuccessfulRequests: 200 responses do not consume the budget', async () => {
        const app = makeApp(fakePool(), { skipSuccessfulRequests: true });
        for (let i = 0; i < 3; i++) {
            expect((await request(app).get('/')).status).toBe(200);
        }
    });

    test('a rejecting decrement does not cause an unhandled rejection', async () => {
        const inner = fakePool();
        const pool = {
            query: jest.fn((sql, params) => (/^\s*UPDATE/i.test(sql)
                ? Promise.reject(new Error('pool timeout'))
                : inner.query(sql, params))),
        };
        const spy = jest.fn();
        const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        process.on('unhandledRejection', spy);
        try {
            const res = await request(makeApp(pool, { skipSuccessfulRequests: true })).get('/');
            for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
            expect(res.status).toBe(200);
            expect(spy).not.toHaveBeenCalled();
            expect(errSpy).toHaveBeenCalledWith('[RateLimitStore] decrement failed:', 'pool timeout');
        } finally {
            process.removeListener('unhandledRejection', spy);
            errSpy.mockRestore();
        }
    });

    test('passOnStoreError lets requests through when the pool throws', async () => {
        const pool = { query: jest.fn().mockRejectedValue(new Error('db down')) };
        const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
        const res = await request(makeApp(pool, { passOnStoreError: true })).get('/');
        spy.mockRestore();
        expect(res.status).toBe(200);
    });
});
