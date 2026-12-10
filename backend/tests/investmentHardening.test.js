// QA hardening of the investment system: price precision, cost basis, duplicate
// holdings, dates, absurd values, delete message.
jest.mock('../src/db/pool', () => ({ query: jest.fn(), connect: jest.fn() }));
jest.mock('../src/utils/fcm', () => ({ notifyOnce: jest.fn(), sendToUser: jest.fn(), userHasTokens: jest.fn() }));
jest.mock('../src/middleware/auth', () => (req, res, next) => {
    req.user = { id: 'user-123' };
    next();
});
jest.mock('../src/utils/txClassifierStore', () => ({
    suggest: jest.fn(), learnInBackground: jest.fn(), unlearnInBackground: jest.fn(), relearnInBackground: jest.fn(),
}));

const express = require('express');
const request = require('supertest');
const pool = require('../src/db/pool');
const { replayLedger, round4 } = require('../src/utils/investmentLedger');

function buildApp() {
    const app = express();
    app.use(express.json());
    app.use('/api/investments', require('../src/routes/investments'));
    app.use('/api/transactions', require('../src/routes/transactions'));
    return app;
}
function fakeClient(handlers) {
    const client = {
        query: jest.fn(async (sql, params) => {
            const hit = handlers.find(([re]) => re.test(sql));
            if (!hit) return { rows: [], rowCount: 0 };
            return typeof hit[1] === 'function' ? hit[1](params, sql) : { rows: hit[1], rowCount: hit[1].length };
        }),
        release: jest.fn(),
    };
    pool.connect.mockResolvedValue(client);
    return client;
}
const ran = (client, re) => client.query.mock.calls.filter(([sql]) => re.test(sql));

beforeEach(() => {
    pool.query.mockReset();
    pool.connect.mockReset();
    pool.query.mockResolvedValue({ rows: [] });
});

describe('unit prices keep 4 decimals', () => {
    test('round4', () => {
        expect(round4(12.34565)).toBe(12.3457);
        expect(round4(133.33333333)).toBe(133.3333);
    });

    test('a replayed average is not cut to 2 decimals', () => {
        const entries = [{ id: 'b', transaction_type: 'buy', units: '10', price_per_unit: '12.3456', avg_price_before: '10.1234' }];
        // 10 @ 10.1234 owned, bought 10 @ 12.3456 -> average 11.2345.
        const out = replayLedger(20, 11.2345, entries, { price: 12.3456 });
        expect(out.avg).toBe(11.2345);
    });
});
