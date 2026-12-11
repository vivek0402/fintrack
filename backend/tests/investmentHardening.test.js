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

describe('cost basis follows what was paid (POST /api/transactions)', () => {
    const post = (amount, details) => request(buildApp()).post('/api/transactions').send({
        type: 'expense', amount, description: 'Buy', date: '2026-01-05', payment_method: 'UPI', account_id: 7,
        investment_details: { type: 'stock', name: 'Infy', units: 10, price_per_unit: 480, ...details },
    });
    const handlers = (extra = []) => [
        [/SELECT id FROM bank_accounts/, [{ id: 7 }]],
        [/INSERT INTO transactions/, [{ id: 'tx-1', date: '2026-01-05', type: 'expense' }]],
        ...extra,
        [/INSERT INTO investments/, [{ id: 'inv-1', units: '10', purchase_price_per_unit: '500', current_nav_or_price: '480' }]],
        [/INSERT INTO investment_transactions/, [{ id: 'led-1' }]],
    ];

    test('amount 5000 for 10 units at 480: cost 500, current price 480', async () => {
        pool.query.mockResolvedValue({ rows: [{ id: 7 }] });
        const client = fakeClient(handlers());
        const res = await post(5000);
        expect(res.status).toBe(201);
        const [, ins] = ran(client, /INSERT INTO investments/)[0];
        expect(ins.slice(4, 7)).toEqual([10, 500, 480]); // units, purchase price, current price
        const [, led] = ran(client, /INSERT INTO investment_transactions/)[0];
        expect(led.slice(2, 5)).toEqual(['buy', 10, 500]);
        expect(led[7]).toBe(500); // avg_price_before of a new holding
    });

    test('within 0.50 of units x price the typed price is kept exactly', async () => {
        pool.query.mockResolvedValue({ rows: [{ id: 7 }] });
        const client = fakeClient(handlers());
        await post(4800.4);
        const [, ins] = ran(client, /INSERT INTO investments/)[0];
        expect(ins.slice(4, 7)).toEqual([10, 480, 480]);
        await post(4799.5); // exactly 0.50 away: counts as a mismatch
        const [, ins2] = ran(client, /INSERT INTO investments/)[1];
        expect(ins2[5]).toBe(479.95);
    });

    test('cost is rounded to 4 decimals', async () => {
        pool.query.mockResolvedValue({ rows: [{ id: 7 }] });
        const client = fakeClient(handlers());
        await post(1000, { units: 3, price_per_unit: 100 });
        expect(ran(client, /INSERT INTO investments/)[0][1][5]).toBe(333.3333);
    });

    test('an existing holding is averaged at the cost paid, current price is the typed one', async () => {
        pool.query.mockResolvedValue({ rows: [{ id: 7 }] });
        const client = fakeClient(handlers([
            [/SELECT \* FROM investments .*FOR UPDATE/, [{ id: 'inv-1', units: '10', purchase_price_per_unit: '300', current_nav_or_price: '320' }]],
            [/UPDATE investments SET/, [{ id: 'inv-1', units: '20', purchase_price_per_unit: '400', current_nav_or_price: '480' }]],
        ]));
        await post(5000);
        const [, upd] = ran(client, /UPDATE investments SET/)[0];
        expect(upd.slice(0, 3)).toEqual([20, 400, 480]);
        const [, led] = ran(client, /INSERT INTO investment_transactions/)[0];
        expect(led[4]).toBe(500);
        expect(Number(led[7])).toBe(300);
    });

    test('a cost price too big for the column is a plain 400', async () => {
        pool.query.mockResolvedValue({ rows: [{ id: 7 }] });
        fakeClient(handlers());
        const res = await post(9000000000, { units: 0.00001, price_per_unit: 1 });
        expect(res.status).toBe(400);
        expect(res.body.error).toBe('That amount is too large.');
    });
});

describe('POST /api/investments adds to an existing holding', () => {
    const body = { type: 'stock', name: '  infy ', units: 5, purchase_price_per_unit: 200, current_nav_or_price: 210, purchase_date: '2026-01-05' };
    const existing = { id: 'inv-1', units: '5.000000', purchase_price_per_unit: '100.0000', current_nav_or_price: '120.0000' };
    const handlers = (row, extra = []) => [
        ...extra,
        [/SELECT \* FROM investments .*FOR UPDATE/, row ? [row] : []],
        [/UPDATE investments SET/, [{ id: 'inv-1', units: '10', purchase_price_per_unit: '150', current_nav_or_price: '210' }]],
        [/INSERT INTO investments/, [{ id: 'inv-new', units: '5', purchase_price_per_unit: '200', current_nav_or_price: '210' }]],
        [/INSERT INTO investment_transactions/, [{ id: 'led-1' }]],
    ];

    test('same name in another case: weighted average, a buy ledger row, no second row', async () => {
        const client = fakeClient(handlers(existing));
        const res = await request(buildApp()).post('/api/investments').send(body);
        expect(res.status).toBe(201);
        expect(ran(client, /INSERT INTO investments/)).toHaveLength(0);
        const [, sel] = ran(client, /SELECT \* FROM investments/)[0];
        expect(sel.slice(0, 3)).toEqual(['user-123', 'stock', 'infy']);
        const [, upd] = ran(client, /UPDATE investments SET/)[0];
        expect(upd.slice(0, 3)).toEqual([10, 150, 210]);
        const [, led] = ran(client, /INSERT INTO investment_transactions/)[0];
        expect(led.slice(2, 5)).toEqual(['buy', 5, 200]);
        expect(Number(led[7])).toBe(100);
        expect(ran(client, /pg_advisory_xact_lock/).length).toBeGreaterThan(0);
        expect(ran(client, /^COMMIT/)).toHaveLength(1);
        expect(ran(client, /INSERT INTO transactions/)).toHaveLength(0);
    });

    test('a sold-out holding is revived at the new price', async () => {
        const client = fakeClient(handlers({ ...existing, units: '0.000000' }));
        await request(buildApp()).post('/api/investments').send(body);
        expect(ran(client, /UPDATE investments SET/)[0][1].slice(0, 3)).toEqual([5, 200, 210]);
    });

    test('a new holding is inserted, with its ledger row, when nothing matches', async () => {
        const client = fakeClient(handlers(null));
        const res = await request(buildApp()).post('/api/investments').send({ ...body, ticker_or_folio: ' INFY ' });
        expect(res.status).toBe(201);
        const [, ins] = ran(client, /INSERT INTO investments/)[0];
        expect(ins.slice(1, 4)).toEqual(['stock', 'infy', 'INFY']);
        expect(ran(client, /INSERT INTO investment_transactions/)).toHaveLength(1);
        expect(ran(client, /pg_advisory_xact_lock/)).toHaveLength(2); // name and ticker
    });

    test('a mutual fund never merges on ticker: one folio holds several schemes', async () => {
        const client = fakeClient(handlers(null));
        await request(buildApp()).post('/api/investments').send({ ...body, type: 'mutual_fund', ticker_or_folio: '123456' });
        const [sql] = ran(client, /FROM investments WHERE user_id/)[0];
        expect(sql).toMatch(/\$2 <> 'mutual_fund'/);
    });

    test('with a bank account the linked expense goes on the existing holding', async () => {
        pool.query.mockResolvedValueOnce({ rows: [{ id: 7 }] });
        const client = fakeClient(handlers(existing, [
            [/is_investment_category = true ORDER BY/, [{ id: 'cat-inv' }]],
            [/INSERT INTO transactions/, [{ id: 'tx-1' }]],
        ]));
        const res = await request(buildApp()).post('/api/investments').send({ ...body, paid_from_account_id: 7 });
        expect(res.status).toBe(201);
        expect(ran(client, /INSERT INTO transactions/)[0][1][3]).toBe(1000);
        expect(ran(client, /INSERT INTO investments/)).toHaveLength(0);
    });

    test.each(['', '   ', 5])('name %p is a 400', async name => {
        const res = await request(buildApp()).post('/api/investments').send({ ...body, name });
        expect(res.status).toBe(400);
        expect(pool.connect).not.toHaveBeenCalled();
    });

    test('PATCH with a blank name is a 400; a real name is trimmed', async () => {
        pool.query.mockResolvedValue({ rows: [{ id: 'inv-1', user_id: 'user-123', units: '5' }] });
        let res = await request(buildApp()).patch('/api/investments/inv-1').send({ name: '   ' });
        expect(res.status).toBe(400);
        pool.query.mockReset();
        pool.query.mockResolvedValue({ rows: [{ id: 'inv-1', user_id: 'user-123', units: '5', name: 'X', purchase_price_per_unit: '1', current_nav_or_price: '1' }] });
        res = await request(buildApp()).patch('/api/investments/inv-1').send({ name: ' Infy ' });
        expect(res.status).toBe(200);
        expect(pool.query.mock.calls[1][1][2]).toBe('Infy');
    });
});

describe('sale date', () => {
    const holding = { id: 'inv-1', user_id: 'user-123', name: 'Infy', units: '10.000000', purchase_price_per_unit: '100', purchase_date_text: '2026-03-10' };
    const sell = date => {
        pool.query.mockResolvedValueOnce({ rows: [{ id: 'inv-1', user_id: 'user-123' }] });
        const client = fakeClient([
            [/FROM investments WHERE id = \$1 .* FOR UPDATE/, [holding]],
            [/UPDATE investments SET units = units -/, [{ ...holding, units: '6' }]],
            [/INSERT INTO investment_transactions/, [{ id: 'led-2' }]],
        ]);
        return request(buildApp()).post('/api/investments/inv-1/sell').send({ units: 4, price_per_unit: 120, date }).then(res => ({ res, client }));
    };

    test('before the purchase date is a plain 400 and nothing is written', async () => {
        const { res, client } = await sell('2026-03-09');
        expect(res.status).toBe(400);
        expect(res.body.error).toBe("You can't sell before you bought it. This holding's purchase date is 2026-03-10, so pick that day or later.");
        expect(ran(client, /INSERT|UPDATE investments/)).toHaveLength(0);
        expect(ran(client, /^ROLLBACK/)).toHaveLength(1);
    });

    test.each(['2026-03-10', '2026-04-01'])('%s is fine', async date => {
        expect((await sell(date)).res.status).toBe(201);
    });
});

describe('PUT /api/transactions/:id on a linked row: date', () => {
    const linked = { id: 'tx-1', type: 'expense', amount: '2000.00', category_id: 'cat-inv', goal_id: null, investment_transaction_id: 'led-1' };

    test('a future date is a plain 400, before anything is locked', async () => {
        pool.query.mockResolvedValue({ rows: [linked] });
        const res = await request(buildApp()).put('/api/transactions/tx-1').send({ date: '2999-01-01' });
        expect(res.status).toBe(400);
        expect(res.body.error).toBe("A buy or sale can't be dated in the future.");
        expect(pool.connect).not.toHaveBeenCalled();
    });

    test('an ordinary row may still be dated in the future', async () => {
        pool.query.mockResolvedValue({ rows: [{ ...linked, investment_transaction_id: null }] });
        fakeClient([[/^UPDATE transactions/, [linked]]]);
        const res = await request(buildApp()).put('/api/transactions/tx-1').send({ date: '2999-01-01' });
        expect(res.status).toBe(200);
    });
});

describe('DELETE /api/investments/:id', () => {
    test('says how many transactions were kept', async () => {
        pool.query.mockResolvedValueOnce({ rows: [{ id: 'inv-1', user_id: 'user-123' }] });
        pool.query.mockResolvedValueOnce({ rows: [{ n: 3 }] });
        const res = await request(buildApp()).delete('/api/investments/inv-1');
        expect(res.body).toEqual({ message: 'Investment deleted', keptTransactions: 3 });
        expect(pool.query.mock.calls[1][0]).toMatch(/DELETE FROM investments/);
    });
});

describe('absurd values are a plain 400', () => {
    const TOO_LARGE = 'That amount is too large.';

    test('POST /api/transactions: amount above NUMERIC(12,2)', async () => {
        const res = await request(buildApp()).post('/api/transactions').send({ type: 'expense', amount: 1e15, description: 'x', date: '2026-01-05' });
        expect(res.status).toBe(400);
        expect(res.body.error).toBe(TOO_LARGE);
    });

    test('POST /api/transactions: units 1e9 x price 1e9', async () => {
        const res = await request(buildApp()).post('/api/transactions').send({
            type: 'expense', amount: 5000, description: 'x', date: '2026-01-05',
            investment_details: { type: 'stock', name: 'Infy', units: 1e9, price_per_unit: 1e9 },
        });
        expect(res.status).toBe(400);
        expect(res.body.error).toBe(TOO_LARGE);
        expect(pool.connect).not.toHaveBeenCalled();
    });

    test('POST /api/investments: units 1e9 x price 1e9', async () => {
        const res = await request(buildApp()).post('/api/investments').send({
            type: 'stock', name: 'Infy', units: 1e9, purchase_price_per_unit: 1e9, current_nav_or_price: 1, purchase_date: '2026-01-05',
        });
        expect(res.status).toBe(400);
        expect(res.body.error).toBe(TOO_LARGE);
    });

    test('POST /api/investments: units beyond the column, price 0', async () => {
        const res = await request(buildApp()).post('/api/investments').send({
            type: 'stock', name: 'Infy', units: 1e20, purchase_price_per_unit: 0, current_nav_or_price: 1, purchase_date: '2026-01-05',
        });
        expect(res.status).toBe(400);
    });

    test('PATCH a current price beyond the column', async () => {
        pool.query.mockResolvedValue({ rows: [{ id: 'inv-1', user_id: 'user-123', units: '5' }] });
        const res = await request(buildApp()).patch('/api/investments/inv-1').send({ current_nav_or_price: 1e12 });
        expect(res.status).toBe(400);
    });

    test('sale proceeds', async () => {
        pool.query.mockResolvedValueOnce({ rows: [{ id: 'inv-1', user_id: 'user-123' }] });
        const res = await request(buildApp()).post('/api/investments/inv-1/sell').send({ units: 1e9, price_per_unit: 1e9, date: '2026-01-05' });
        expect(res.status).toBe(400);
        expect(res.body.error).toBe(TOO_LARGE);
    });

    test('PUT amount 1e15', async () => {
        const res = await request(buildApp()).put('/api/transactions/tx-1').send({ amount: 1e15 });
        expect(res.status).toBe(400);
        expect(res.body.error).toBe(TOO_LARGE);
    });

    test('PUT on a linked row whose new price per unit would not fit', async () => {
        const linked = { id: 'tx-1', type: 'expense', amount: '2000.00', category_id: 'cat-inv', goal_id: null, investment_transaction_id: 'led-1' };
        pool.query.mockResolvedValue({ rows: [linked] });
        const client = fakeClient([
            [/SELECT \* FROM transactions .* FOR UPDATE/, [linked]],
            [/^UPDATE transactions/, [linked]],
            [/SELECT investment_id FROM investment_transactions/, [{ investment_id: 'inv-1' }]],
            [/FROM investment_transactions WHERE id = \$1/, [{ id: 'led-1', investment_id: 'inv-1', seq: '1', transaction_type: 'buy', units: '0.000001', price_per_unit: '1', avg_price_before: '1' }]],
            [/FROM investments WHERE id = \$1/, [{ id: 'inv-1', units: '0.000001', purchase_price_per_unit: '1' }]],
            [/FROM investment_transactions WHERE investment_id/, [{ id: 'led-1', transaction_type: 'buy', units: '0.000001', price_per_unit: '1', avg_price_before: '1' }]],
        ]);
        const res = await request(buildApp()).put('/api/transactions/tx-1').send({ amount: 9999999999 });
        expect(res.status).toBe(400);
        expect(res.body.error).toBe(TOO_LARGE);
        expect(ran(client, /^ROLLBACK/)).toHaveLength(1);
        expect(ran(client, /^COMMIT/)).toHaveLength(0);
    });

    test('a normal sale with 4-decimal price still works', async () => {
        expect(require('../src/utils/investmentLedger').holdingTooLarge(10, 12.3456)).toBe(false);
    });
});

describe('review follow-ups', () => {
    test('PATCH price is size-checked against the units already held', async () => {
        pool.query.mockResolvedValue({ rows: [{ id: 'inv-1', user_id: 'user-123', units: '1000000000' }] });
        const res = await request(buildApp()).patch('/api/investments/inv-1').send({ current_nav_or_price: 1e9 });
        expect(res.status).toBe(400);
        expect(res.body.error).toBe('That amount is too large.');
    });

    test('a linked sale cannot be moved before the purchase date', async () => {
        const linked = { id: 'tx-1', type: 'income', amount: '2000.00', category_id: 'cat-inv', goal_id: null, investment_transaction_id: 'led-1' };
        pool.query.mockResolvedValue({ rows: [linked] });
        const client = fakeClient([
            [/purchase_date::text AS first/, [{ first: '2026-03-10' }]],
            [/SELECT \* FROM transactions .* FOR UPDATE/, [linked]],
            [/^UPDATE transactions/, [linked]],
            [/SELECT investment_id FROM investment_transactions/, [{ investment_id: 'inv-1' }]],
            [/FROM investment_transactions WHERE id = \$1/, [{ id: 'led-1', investment_id: 'inv-1', seq: '2', transaction_type: 'sell', units: '1', price_per_unit: '1', avg_price_before: '1' }]],
            [/FROM investments WHERE id = \$1/, [{ id: 'inv-1', units: '1', purchase_price_per_unit: '1' }]],
            [/FROM investment_transactions WHERE investment_id/, [{ id: 'led-1', transaction_type: 'sell', units: '1', price_per_unit: '1', avg_price_before: '1' }]],
        ]);
        const res = await request(buildApp()).put('/api/transactions/tx-1').send({ date: '2026-03-01' });
        expect(res.status).toBe(400);
        expect(res.body.error).toMatch(/before you bought/);
        expect(ran(client, /^COMMIT/)).toHaveLength(0);
    });

    test('a scheme-code buy adopts a hand-typed holding of the same name', async () => {
        pool.query.mockResolvedValue({ rows: [{ id: 7 }] });
        const client = fakeClient([
            [/SELECT id FROM bank_accounts/, [{ id: 7 }]],
            [/INSERT INTO transactions/, [{ id: 'tx-1', date: '2026-01-05', type: 'expense' }]],
            [/INSERT INTO investments/, [{ id: 'inv-1', units: '10', purchase_price_per_unit: '500', current_nav_or_price: '480' }]],
            [/INSERT INTO investment_transactions/, [{ id: 'led-1' }]],
        ]);
        await request(buildApp()).post('/api/transactions').send({
            type: 'expense', amount: 4800, description: 'Buy', date: '2026-01-05', payment_method: 'UPI', account_id: 7,
            investment_details: { type: 'mutual_fund', name: 'Axis Bluechip', units: 10, price_per_unit: 480, scheme_code: '12345' },
        });
        const adopt = ran(client, /UPDATE investments SET scheme_code/);
        expect(adopt).toHaveLength(1);
        expect(adopt[0][1]).toEqual(['user-123', '12345', 'Axis Bluechip']);
    });

    test('PATCH ticker: passed through trimmed by SQL; a non-text ticker is a 400', async () => {
        pool.query.mockResolvedValue({ rows: [{ id: 'inv-1', user_id: 'user-123', units: '5', name: 'X', purchase_price_per_unit: '1', current_nav_or_price: '1' }] });
        let res = await request(buildApp()).patch('/api/investments/inv-1').send({ ticker_or_folio: ' btc ' });
        expect(res.status).toBe(200);
        const params = pool.query.mock.calls[1][1];
        expect(params.slice(-2)).toEqual([true, ' btc ']);
        res = await request(buildApp()).patch('/api/investments/inv-1').send({ ticker_or_folio: 5 });
        expect(res.status).toBe(400);
        pool.query.mockClear();
        await request(buildApp()).patch('/api/investments/inv-1').send({ current_nav_or_price: 2 });
        expect(pool.query.mock.calls[1][1].slice(-2)).toEqual([false, null]);
    });
});
