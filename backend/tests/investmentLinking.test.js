// Linking bank transactions to holdings: buy, sell, edit and delete.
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
const { replayLedger } = require('../src/utils/investmentLedger');

function buildApp() {
    const app = express();
    app.use(express.json());
    app.use('/api/investments', require('../src/routes/investments'));
    app.use('/api/transactions', require('../src/routes/transactions'));
    app.use('/api/credit-cards', require('../src/routes/creditCards'));
    return app;
}

// A client whose answers come from the first [regex, answer] that matches.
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

const buy = (id, units, price, avgBefore) => ({ id, transaction_type: 'buy', units, price_per_unit: price, avg_price_before: avgBefore });
const sell = (id, units, price, avgBefore) => ({ id, transaction_type: 'sell', units, price_per_unit: price, avg_price_before: avgBefore });

describe('replayLedger', () => {
    test('removing the latest buy restores the earlier units and average exactly', () => {
        // 10 @ 100 owned, then bought 10 @ 200 (average 150).
        expect(replayLedger(20, 150, [buy('b', 10, 200, 100)], { remove: true }))
            .toMatchObject({ ok: true, units: 10, avg: 100 });
    });

    test('removing a buy after a sale re-averages as if it never happened', () => {
        // 10 @ 100, buy 10 @ 200, sell 5 -> 15 @ 150. Without the buy: 5 @ 100.
        const out = replayLedger(15, 150, [buy('b', 10, 200, 100), sell('s', 5, 300, 150)], { remove: true });
        expect(out).toMatchObject({ ok: true, units: 5, avg: 100 });
        expect(out.updates).toEqual([{ id: 's', avg_price_before: 100 }]);
    });

    test('refuses when a later sale needed the units of this buy', () => {
        // 5 owned, bought 10, sold 5: the 5 owned before cover that sale.
        expect(replayLedger(10, 100, [buy('b', 10, 100, 100), sell('s', 5, 100, 100)], { remove: true }))
            .toMatchObject({ ok: true, units: 0 });
        // Sold 6: they don't.
        expect(replayLedger(9, 100, [buy('b', 10, 100, 100), sell('s', 6, 100, 100)], { remove: true }))
            .toEqual({ ok: false });
        // Enough units today, but only because of a purchase made after the sale.
        expect(replayLedger(20, 50, [buy('a', 10, 10, 10), sell('s', 10, 10, 10), buy('c', 20, 50, 10)], { remove: true }))
            .toEqual({ ok: false });
    });

    test('removing a sale adds the units back, re-averaging later buys', () => {
        expect(replayLedger(5, 100, [sell('s', 5, 300, 100)], { remove: true }))
            .toMatchObject({ ok: true, units: 10, avg: 100 });
        // 10 @ 100, sell 5, buy 5 @ 200 -> 10 @ 150. Without the sale: 15 @ 133.33.
        expect(replayLedger(10, 150, [sell('s', 5, 1, 100), buy('b', 5, 200, 100)], { remove: true }))
            .toMatchObject({ ok: true, units: 15, avg: 133.3333 });
    });

    test('a new price on a buy changes the average and not the units', () => {
        expect(replayLedger(20, 150, [buy('b', 10, 200, 100)], { price: 300 }))
            .toMatchObject({ ok: true, units: 20, avg: 200 });
    });

    test('a fully sold holding can be bought again', () => {
        expect(replayLedger(5, 40, [buy('b', 5, 40, 10)], { price: 50 })).toMatchObject({ units: 5, avg: 50 });
    });
});

describe('POST /api/investments with paid_from_account_id', () => {
    const body = { type: 'stock', name: 'Infy', units: 3, purchase_price_per_unit: 100.333, current_nav_or_price: 110, purchase_date: '2026-01-05' };
    const holding = { id: 'inv-1', units: '3.000000', purchase_price_per_unit: '100.33', current_nav_or_price: '110.00' };

    test('creates holding, buy ledger row and a linked expense in one transaction', async () => {
        pool.query.mockResolvedValueOnce({ rows: [{ id: 7 }] }); // account ownership
        const client = fakeClient([
            [/INSERT INTO investments /, [holding]],
            [/INSERT INTO investment_transactions/, [{ id: 'led-1' }]],
            [/is_investment_category = true ORDER BY/, [{ id: 'cat-inv' }]],
            [/INSERT INTO transactions/, [{ id: 'tx-1' }]],
        ]);
        const res = await request(buildApp()).post('/api/investments').send({ ...body, paid_from_account_id: 7 });

        expect(res.status).toBe(201);
        expect(res.body.transaction).toEqual({ id: 'tx-1' });
        const [, params] = ran(client, /INSERT INTO transactions/)[0];
        expect(params).toEqual(['user-123', 'cat-inv', 'expense', 301, 'Bought Infy', '2026-01-05', 7, 'led-1']);
        expect(ran(client, /^COMMIT/)).toHaveLength(1);
    });

    test('creates the investment category when the user has none', async () => {
        pool.query.mockResolvedValueOnce({ rows: [{ id: 7 }] });
        const client = fakeClient([
            [/INSERT INTO investments /, [holding]],
            [/INSERT INTO investment_transactions/, [{ id: 'led-1' }]],
            [/INSERT INTO categories/, [{ id: 'cat-new' }]],
            [/INSERT INTO transactions/, [{ id: 'tx-1' }]],
        ]);
        await request(buildApp()).post('/api/investments').send({ ...body, paid_from_account_id: 7 });
        expect(ran(client, /INSERT INTO transactions/)[0][1][1]).toBe('cat-new');
    });

    test('400 for an account that is not the user\'s, and nothing is written', async () => {
        const res = await request(buildApp()).post('/api/investments').send({ ...body, paid_from_account_id: 99 });
        expect(res.status).toBe(400);
        expect(pool.connect).not.toHaveBeenCalled();
    });

    test('400 when there is nothing to pay', async () => {
        const res = await request(buildApp()).post('/api/investments')
            .send({ ...body, purchase_price_per_unit: 0, paid_from_account_id: 7 });
        expect(res.status).toBe(400);
        expect(pool.connect).not.toHaveBeenCalled();
    });

    test('without the account no transaction is created, but the buy is on the ledger', async () => {
        const client = fakeClient([
            [/INSERT INTO investments /, [holding]],
            [/INSERT INTO investment_transactions/, [{ id: 'led-1' }]],
        ]);
        const res = await request(buildApp()).post('/api/investments').send(body);
        expect(res.status).toBe(201);
        expect(res.body.transaction).toBeUndefined();
        expect(ran(client, /INSERT INTO transactions/)).toHaveLength(0);
        expect(ran(client, /INSERT INTO investment_transactions/)).toHaveLength(1);
    });
});

describe('POST /api/investments/:id/sell', () => {
    const holding = { id: 'inv-1', user_id: 'user-123', name: 'Infy', units: '10.000000', purchase_price_per_unit: '100.00', current_nav_or_price: '110.00' };
    const handlers = () => [
        [/FROM investments WHERE id = \$1 .* FOR UPDATE/, [holding]],
        [/UPDATE investments SET units = units -/, [{ ...holding, units: '6.000000' }]],
        [/INSERT INTO investment_transactions/, [{ id: 'led-2' }]],
        [/is_investment_category = true ORDER BY/, [{ id: 'cat-inv' }]],
        [/INSERT INTO transactions/, [{ id: 'tx-2' }]],
    ];
    const post = body => request(buildApp()).post('/api/investments/inv-1/sell').send(body);
    const owned = () => pool.query.mockResolvedValueOnce({ rows: [{ id: 'inv-1', user_id: 'user-123' }] });

    test('records the sale and a linked income row', async () => {
        owned();
        pool.query.mockResolvedValueOnce({ rows: [{ id: 7 }] });
        const client = fakeClient(handlers());
        const res = await post({ units: 4, price_per_unit: 120, date: '2026-02-01', account_id: 7 });

        expect(res.status).toBe(201);
        expect(res.body.investment.units).toBe('6.000000');
        expect(res.body.transaction).toEqual({ id: 'tx-2' });
        expect(ran(client, /INSERT INTO investment_transactions/)[0][1])
            .toEqual(['inv-1', 'user-123', 'sell', 4, 120, '2026-02-01', null, '100.00']);
        expect(ran(client, /INSERT INTO transactions/)[0][1])
            .toEqual(['user-123', 'cat-inv', 'income', 480, 'Sold Infy', '2026-02-01', 7, 'led-2']);
    });

    test.each([
        ['no account', { units: 4, price_per_unit: 120, date: '2026-02-01' }],
        ['zero proceeds', { units: 4, price_per_unit: 0, date: '2026-02-01', account_id: 7 }],
    ])('no transaction with %s', async (_label, body) => {
        owned();
        if (body.account_id) pool.query.mockResolvedValueOnce({ rows: [{ id: 7 }] });
        const client = fakeClient(handlers());
        const res = await post(body);
        expect(res.status).toBe(201);
        expect(res.body.transaction).toBeNull();
        expect(ran(client, /INSERT INTO transactions/)).toHaveLength(0);
    });

    test('400 when selling more than held, nothing written', async () => {
        owned();
        const client = fakeClient(handlers());
        const res = await post({ units: 10.5, price_per_unit: 120, date: '2026-02-01' });
        expect(res.status).toBe(400);
        expect(res.body.code).toBe('INSUFFICIENT_UNITS');
        expect(ran(client, /INSERT|UPDATE investments/)).toHaveLength(0);
        expect(ran(client, /^ROLLBACK/)).toHaveLength(1);
    });

    test.each([
        { units: 0, price_per_unit: 1, date: '2026-02-01' },
        { units: 0.0000001, price_per_unit: 1, date: '2026-02-01' },
        { units: 1, price_per_unit: -1, date: '2026-02-01' },
        { units: 1, price_per_unit: 1, date: 'yesterday' },
        { units: 1, price_per_unit: 1, date: '2999-01-01' },
        { units: 1, price_per_unit: 1, date: '2026-02-01', account_id: 'abc' },
    ])('400 for %j', async body => {
        owned();
        expect((await post(body)).status).toBe(400);
        expect(pool.connect).not.toHaveBeenCalled();
    });

    test('403 for another user\'s holding, 404 for a missing one', async () => {
        const body = { units: 1, price_per_unit: 1, date: '2026-02-01' };
        pool.query.mockResolvedValueOnce({ rows: [{ id: 'inv-1', user_id: 'someone-else' }] });
        expect((await post(body)).status).toBe(403);
        expect((await post(body)).status).toBe(404);
    });
});

describe('holdings with no units left', () => {
    test.each(['/api/investments', '/api/investments/summary'])('are not returned by %s', async path => {
        await request(buildApp()).get(path);
        expect(pool.query.mock.calls[0][0]).toMatch(/units > 0/);
    });
});

describe('POST /api/transactions with investment_details', () => {
    test('stores the link to the ledger row', async () => {
        const client = fakeClient([
            [/INSERT INTO transactions/, [{ id: 'tx-1', date: '2026-01-05', type: 'expense' }]],
            [/INSERT INTO investments/, [{ id: 'inv-1', units: '5', purchase_price_per_unit: '10', current_nav_or_price: '10' }]],
            [/INSERT INTO investment_transactions/, [{ id: 'led-1' }]],
        ]);
        const res = await request(buildApp()).post('/api/transactions').send({
            type: 'expense', amount: 50, description: 'Buy', date: '2026-01-05', payment_method: 'Cash',
            investment_details: { type: 'stock', name: 'Infy', units: 5, price_per_unit: 10 },
        });
        expect(res.status).toBe(201);
        expect(res.body.transaction.investment_transaction_id).toBe('led-1');
        expect(ran(client, /UPDATE transactions SET investment_transaction_id/)[0][1]).toEqual(['led-1', 'tx-1']);
        expect(ran(client, /SELECT \* FROM investments .* FOR UPDATE/)).toHaveLength(1);
    });
});

const ledgerHandlers = ({ holding, entries, saleRows = [] }) => [
    [/SELECT investment_id FROM investment_transactions/, [{ investment_id: 'inv-1' }]],
    [/FROM investment_transactions WHERE id = \$1/, [entries[0]]],
    [/FROM investments WHERE id = \$1/, [holding]],
    [/FROM investment_transactions WHERE investment_id/, entries],
    [/SELECT 1 FROM transactions WHERE investment_transaction_id/, saleRows],
];
const entry = (id, type, units, price, avgBefore) => ({
    id, investment_id: 'inv-1', seq: '1', transaction_type: type,
    units: String(units), price_per_unit: String(price), avg_price_before: String(avgBefore),
});

describe('DELETE /api/transactions/:id on a linked row', () => {
    const deleted = { id: 'tx-1', amount: '2000.00', type: 'expense', investment_transaction_id: 'led-1' };
    const del = () => request(buildApp()).delete('/api/transactions/tx-1');

    test('reverses the buy and removes its ledger row', async () => {
        const client = fakeClient([
            [/^DELETE FROM transactions WHERE id/, [deleted]],
            ...ledgerHandlers({
                holding: { id: 'inv-1', units: '20.000000', purchase_price_per_unit: '150.00' },
                entries: [entry('led-1', 'buy', 10, 200, 100)],
            }),
        ]);
        expect((await del()).status).toBe(200);
        expect(ran(client, /UPDATE investments SET units/)[0][1]).toEqual([10, 100, 'inv-1']);
        expect(ran(client, /DELETE FROM investment_transactions/)[0][1]).toEqual(['led-1']);
        expect(ran(client, /^COMMIT/)).toHaveLength(1);
    });

    test.each([
        [[{}], /delete the sale first/i],
        [[], /delete the holding/i],
    ])('409 when the units were sold since, and nothing is committed', async (saleRows, message) => {
        const client = fakeClient([
            [/^DELETE FROM transactions WHERE id/, [deleted]],
            ...ledgerHandlers({
                holding: { id: 'inv-1', units: '2.000000', purchase_price_per_unit: '200.00' },
                entries: [entry('led-1', 'buy', 10, 200, 200), entry('led-2', 'sell', 8, 1, 200)],
                saleRows,
            }),
        ]);
        const res = await del();
        expect(res.status).toBe(409);
        expect(res.body.code).toBe('SOLD_SINCE');
        expect(res.body.error).toMatch(message);
        expect(ran(client, /^ROLLBACK/)).toHaveLength(1);
        expect(ran(client, /^COMMIT|UPDATE investments|DELETE FROM investment_transactions/)).toHaveLength(0);
    });

    // Whole holding sold without a bank row (or at price 0): it is hidden and
    // there is nothing the user could delete first.
    test('a fully sold holding with no sale transaction lets the purchase go, unchanged', async () => {
        const client = fakeClient([
            [/^DELETE FROM transactions WHERE id/, [deleted]],
            ...ledgerHandlers({
                holding: { id: 'inv-1', units: '0.000000', purchase_price_per_unit: '200.00' },
                entries: [entry('led-1', 'buy', 10, 200, 200), entry('led-2', 'sell', 10, 0, 200)],
            }),
        ]);
        expect((await del()).status).toBe(200);
        expect(ran(client, /^COMMIT/)).toHaveLength(1);
        expect(ran(client, /UPDATE investments|UPDATE investment_transactions|DELETE FROM investment_transactions/)).toHaveLength(0);
    });

    test('a fully sold holding with a sale transaction still asks for that first', async () => {
        const client = fakeClient([
            [/^DELETE FROM transactions WHERE id/, [deleted]],
            ...ledgerHandlers({
                holding: { id: 'inv-1', units: '0.000000', purchase_price_per_unit: '200.00' },
                entries: [entry('led-1', 'buy', 10, 200, 200), entry('led-2', 'sell', 10, 250, 200)],
                saleRows: [{}],
            }),
        ]);
        const res = await del();
        expect(res.status).toBe(409);
        expect(res.body.error).toMatch(/delete the sale first/i);
        expect(ran(client, /^COMMIT/)).toHaveLength(0);
    });

    // Two deletes on one holding must queue, not deadlock: every path takes the
    // holding before any of its ledger rows.
    test('locks the holding before the ledger row', async () => {
        const client = fakeClient([
            [/^DELETE FROM transactions WHERE id/, [deleted]],
            ...ledgerHandlers({
                holding: { id: 'inv-1', units: '20.000000', purchase_price_per_unit: '150.00' },
                entries: [entry('led-1', 'buy', 10, 200, 100)],
            }),
        ]);
        await del();
        const locks = client.query.mock.calls.map(([sql]) => sql).filter(sql => /FOR UPDATE/.test(sql));
        expect(locks[0]).toMatch(/FROM investments /);
        expect(locks[1]).toMatch(/FROM investment_transactions /);
    });

    test('an unlinked row never touches holdings', async () => {
        const client = fakeClient([[/^DELETE FROM transactions WHERE id/, [{ ...deleted, investment_transaction_id: null }]]]);
        expect((await del()).status).toBe(200);
        expect(ran(client, /investment/)).toHaveLength(0);
    });
});

describe('PUT /api/transactions/:id on a linked row', () => {
    const before = { id: 'tx-1', type: 'expense', amount: '2000.00', category_id: 'cat-inv', goal_id: null, investment_transaction_id: 'led-1' };
    const setup = () => {
        pool.query.mockImplementation(async sql => {
            if (/FROM categories/.test(sql)) return { rows: [{ id: 'x' }] };
            return { rows: [before] };
        });
        return fakeClient([
            [/SELECT \* FROM transactions .* FOR UPDATE/, [before]],
            [/FROM categories WHERE id = ANY/, [{ id: 'cat-inv', is_investment_category: true }, { id: 'cat-food', is_investment_category: false }]],
            [/^UPDATE transactions/, [before]],
            ...ledgerHandlers({
                holding: { id: 'inv-1', units: '20.000000', purchase_price_per_unit: '150.00' },
                entries: [entry('led-1', 'buy', 10, 200, 100)],
            }),
        ]);
    };
    const put = body => request(buildApp()).put('/api/transactions/tx-1').send(body);

    test('a new amount rewrites the unit price and the average', async () => {
        const client = setup();
        expect((await put({ amount: 3000, category_id: 'cat-inv' })).status).toBe(200);
        expect(ran(client, /UPDATE investment_transactions SET price_per_unit/)[0][1]).toEqual([300, 'led-1']);
        expect(ran(client, /UPDATE investments SET purchase_price_per_unit/)[0][1]).toEqual([200, 'inv-1']);
    });

    test('a new date moves the ledger row; an unchanged amount leaves the price alone', async () => {
        const client = setup();
        await put({ amount: 2000, date: '2026-03-01', category_id: 'cat-inv' });
        expect(ran(client, /UPDATE investment_transactions SET transaction_date/)[0][1]).toEqual(['2026-03-01', 'led-1']);
        expect(ran(client, /price_per_unit|UPDATE investments/)).toHaveLength(0);
    });

    test('omitting category_id keeps the investment category', async () => {
        const client = setup();
        await put({ description: 'renamed' });
        expect(ran(client, /^UPDATE transactions/)[0][1][6]).toBe('cat-inv');
    });

    test.each([
        { type: 'income', category_id: 'cat-inv' },
        { category_id: 'cat-food' },
        { category_id: null },
    ])('409 for %j', async body => {
        const client = setup();
        const res = await put(body);
        expect(res.status).toBe(409);
        expect(res.body.code).toBe('LINKED_INVESTMENT');
        expect(res.body.error).toMatch(/delete it and add it again/i);
        expect(ran(client, /^UPDATE|^COMMIT/)).toHaveLength(0);
    });
});

// Replaying the ledger assumes it explains the units; after a hand edit it no
// longer does, so the holding's transactions become plain rows.
describe('PATCH /api/investments/:id and linked transactions', () => {
    const holding = { id: 'inv-1', user_id: 'user-123', units: '10.000000', purchase_price_per_unit: '100.00', current_nav_or_price: '110.00' };
    const patch = body => request(buildApp()).patch('/api/investments/inv-1').send(body);
    const setup = () => {
        pool.query.mockResolvedValue({ rows: [holding] });
        return fakeClient([[/^UPDATE investments/, [{ ...holding, units: '8.000000' }]]]);
    };

    test('new units unlink the holding\'s transactions in the same DB transaction', async () => {
        const client = setup();
        const res = await patch({ units: 8 });
        expect(res.status).toBe(200);
        expect(res.body.investment.units).toBe('8.000000');
        const sqls = client.query.mock.calls.map(([sql]) => sql);
        expect(sqls[0]).toBe('BEGIN');
        expect(sqls.at(-1)).toBe('COMMIT');
        // Transactions before the holding: the lock order DELETE and PUT use.
        expect(sqls[1]).toMatch(/^UPDATE transactions SET investment_transaction_id = NULL/);
        expect(sqls[1]).toMatch(/FROM investment_transactions WHERE investment_id = \$2/);
        expect(client.query.mock.calls[1][1]).toEqual(['user-123', 'inv-1']);
        expect(sqls[2]).toMatch(/^UPDATE investments/);
        expect(pool.query.mock.calls.some(([sql]) => /UPDATE/.test(sql))).toBe(false);
    });

    test.each([
        { current_nav_or_price: 120 },
        { name: 'Infosys' },
        { units: 10, name: 'Infosys' },
    ])('%j leaves them linked', async body => {
        const client = setup();
        expect((await patch(body)).status).toBe(200);
        const all = [...pool.query.mock.calls, ...client.query.mock.calls].map(([sql]) => sql);
        expect(all.filter(sql => /investment_transaction_id/.test(sql))).toHaveLength(0);
    });
});

describe('a linked row is not a card bill payment', () => {
    test('POST /pay refuses to link it', async () => {
        const client = fakeClient([
            [/FROM credit_cards/, [{ id: 1 }]],
            [/FROM transactions t/, [{ id: 'tx-1', type: 'expense', tags: [], investment_transaction_id: 'led-1' }]],
        ]);
        const res = await request(buildApp()).post('/api/credit-cards/1/pay').send({ link_transaction_id: 'tx-1' });
        expect(res.status).toBe(409);
        expect(ran(client, /^UPDATE|^INSERT/)).toHaveLength(0);
    });
});
