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

    test('passOnStoreError lets requests through when the pool throws', async () => {
        const pool = { query: jest.fn().mockRejectedValue(new Error('db down')) };
        const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
        const res = await request(makeApp(pool, { passOnStoreError: true })).get('/');
        spy.mockRestore();
        expect(res.status).toBe(200);
    });
});
