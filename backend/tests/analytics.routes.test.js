process.env.JWT_SECRET = 'test-secret';

jest.mock('../src/db/pool', () => ({
    query: jest.fn(),
    connect: jest.fn(),
}));
jest.mock('../src/middleware/auth', () => (req, res, next) => {
    req.user = { id: 'user-123', email: 'test@example.com' };
    next();
});

const express = require('express');
const request = require('supertest');
const pool = require('../src/db/pool');
const analyticsRouter = require('../src/routes/analytics');

const app = express();
app.use(express.json());
app.use('/api/analytics', analyticsRouter);

afterEach(() => {
    pool.query.mockReset();
});

// Credit-card balance helpers now issue a second query (active EMI
// principal for the user) after the cards query. Default that to "no active
// EMIs" globally; any test that cares about EMI behaviour overrides it with
// an explicit mockResolvedValueOnce queued before this default kicks in.
beforeEach(() => {
    pool.query.mockResolvedValue({ rows: [] });
});

// The largest untested route file, feeding the whole Analytics page. Focus is
// on /wealth-velocity, which carries the most derived logic -- and whose
// `trend` value is what the dashboard's WealthVelocityWidget renders as its
// Accelerating / Decelerating / Steady badge.

const snapshot = (date, netWorth) => ({ snapshot_date: date, net_worth: String(netWorth) });

/** N monthly snapshots stepping by a fixed amount. */
const series = (values) =>
    values.map((v, i) => snapshot(`2026-0${(i % 9) + 1}-01`, v));

describe('GET /wealth-velocity', () => {
    it('reports insufficient_data with fewer than two snapshots', async () => {
        pool.query.mockResolvedValueOnce({ rows: [snapshot('2026-08-01', 100000)] });
        const res = await request(app).get('/api/analytics/wealth-velocity');

        expect(res.status).toBe(200);
        expect(res.body.trend).toBe('insufficient_data');
        expect(res.body.mom_changes).toEqual([]);
        expect(res.body.avg_monthly_growth).toBe(0);
        expect(res.body.message).toMatch(/at least 2 months/i);
    });

    it('handles a user with no snapshots at all', async () => {
        pool.query.mockResolvedValueOnce({ rows: [] });
        const res = await request(app).get('/api/analytics/wealth-velocity');

        expect(res.status).toBe(200);
        expect(res.body.snapshots).toEqual([]);
        expect(res.body.trend).toBe('insufficient_data');
    });

    it('computes month-over-month changes between consecutive snapshots', async () => {
        pool.query.mockResolvedValueOnce({ rows: series([100000, 110000, 121000]) });
        const res = await request(app).get('/api/analytics/wealth-velocity');

        expect(res.body.mom_changes).toHaveLength(2);
        expect(res.body.mom_changes[0].absolute_change).toBe(10000);
        expect(res.body.mom_changes[0].pct_change).toBe(10);
        expect(res.body.mom_changes[1].absolute_change).toBe(11000);
        expect(res.body.avg_monthly_growth).toBe(10500);
    });

    it('reports negative movement rather than clamping it', async () => {
        pool.query.mockResolvedValueOnce({ rows: series([100000, 90000]) });
        const res = await request(app).get('/api/analytics/wealth-velocity');

        expect(res.body.mom_changes[0].absolute_change).toBe(-10000);
        expect(res.body.mom_changes[0].pct_change).toBe(-10);
        expect(res.body.avg_monthly_growth).toBeLessThan(0);
    });

    it('does not divide by zero when the previous net worth was zero', async () => {
        // A brand-new user's first snapshot is often 0; without the guard the
        // percentage would be Infinity and serialise as null through JSON.
        pool.query.mockResolvedValueOnce({ rows: series([0, 50000]) });
        const res = await request(app).get('/api/analytics/wealth-velocity');

        expect(res.body.mom_changes[0].pct_change).toBe(0);
        expect(res.body.mom_changes[0].absolute_change).toBe(50000);
    });

    it('measures percentage against the magnitude of a negative net worth', async () => {
        // Someone in net debt moving from -100k to -50k has improved; dividing
        // by the raw (negative) figure would report that improvement as -50%.
        pool.query.mockResolvedValueOnce({ rows: series([-100000, -50000]) });
        const res = await request(app).get('/api/analytics/wealth-velocity');

        expect(res.body.mom_changes[0].absolute_change).toBe(50000);
        expect(res.body.mom_changes[0].pct_change).toBe(50);
    });

    it('stays insufficient_data for trend until six snapshots exist', async () => {
        // Changes and averages are still returned -- only the trend label is
        // withheld, because it compares the last three months against the
        // previous three.
        pool.query.mockResolvedValueOnce({ rows: series([100, 200, 300, 400, 500]) });
        const res = await request(app).get('/api/analytics/wealth-velocity');

        expect(res.body.mom_changes).toHaveLength(4);
        expect(res.body.trend).toBe('insufficient_data');
    });

    it('calls growth that is speeding up "accelerating"', async () => {
        // First three steps +1000 each, last three +5000 each.
        pool.query.mockResolvedValueOnce({
            rows: series([0, 1000, 2000, 3000, 8000, 13000, 18000]),
        });
        const res = await request(app).get('/api/analytics/wealth-velocity');
        expect(res.body.trend).toBe('accelerating');
    });

    it('calls growth that is slowing down "decelerating"', async () => {
        pool.query.mockResolvedValueOnce({
            rows: series([0, 5000, 10000, 15000, 16000, 17000, 18000]),
        });
        const res = await request(app).get('/api/analytics/wealth-velocity');
        expect(res.body.trend).toBe('decelerating');
    });

    it('calls steady growth "steady", within the 5% tolerance either way', async () => {
        pool.query.mockResolvedValueOnce({
            rows: series([0, 1000, 2000, 3000, 4000, 5000, 6000]),
        });
        const res = await request(app).get('/api/analytics/wealth-velocity');
        expect(res.body.trend).toBe('steady');
    });

    it('coerces the numeric column out of the strings pg returns', async () => {
        // net_worth arrives as a string; leaving it uncoerced would make the
        // subtraction concatenate instead.
        pool.query.mockResolvedValueOnce({ rows: series([100000, 110000]) });
        const res = await request(app).get('/api/analytics/wealth-velocity');

        expect(typeof res.body.snapshots[0].net_worth).toBe('number');
        expect(typeof res.body.mom_changes[0].absolute_change).toBe('number');
    });

    it('scopes the query to the authenticated user', async () => {
        pool.query.mockResolvedValueOnce({ rows: [] });
        await request(app).get('/api/analytics/wealth-velocity');

        const [sql, params] = pool.query.mock.calls[0];
        expect(sql).toMatch(/user_id = \$1/);
        expect(params).toEqual(['user-123']);
    });

    it('returns 500 rather than leaking a database error', async () => {
        pool.query.mockRejectedValueOnce(new Error('relation does not exist'));
        const res = await request(app).get('/api/analytics/wealth-velocity');

        expect(res.status).toBe(500);
        expect(res.body.error).toBe('Server error.');
        expect(JSON.stringify(res.body)).not.toMatch(/relation does not exist/);
    });
});

describe('GET /api/analytics/networth', () => {
    test('includes personal loan receivable/payable in assets and liabilities', async () => {
        pool.query
            .mockResolvedValueOnce({ rows: [{ total: '100000' }] })  // bank balance
            .mockResolvedValueOnce({ rows: [{ total: '50000' }] })   // investments
            .mockResolvedValueOnce({ rows: [{ id: 1, current_outstanding_balance: '20000' }] }) // credit outstanding (fetchTotalCreditCardOutstanding)
            .mockResolvedValueOnce({ rows: [{ total: '30000' }] })   // loans outstanding
            .mockResolvedValueOnce({ rows: [                         // fetchPersonalLoanTotals -> fetchPersonalLoansWithBalance
                { id: 'l1', direction: 'lent', outstanding_amount: '4000', repaid_amount: '0', written_off_at: null },
                { id: 'l2', direction: 'borrowed', outstanding_amount: '1000', repaid_amount: '0', written_off_at: null },
            ] })
            .mockResolvedValueOnce({ rows: [] }) // net_worth_snapshots upsert
            .mockResolvedValueOnce({ rows: [] }); // history select

        const res = await request(app).get('/api/analytics/networth');

        expect(res.status).toBe(200);
        expect(res.body.current.total_personal_loans_receivable).toBe(4000);
        expect(res.body.current.total_personal_loans_payable).toBe(1000);
        expect(res.body.current.total_assets).toBe(100000 + 50000 + 4000);
        expect(res.body.current.total_liabilities).toBe(20000 + 30000 + 1000);
    });
});

describe('route surface', () => {
    it('scopes every listed endpoint to the authenticated user', async () => {
        // A missing user_id predicate on any of these would expose another
        // user's data, so it is worth asserting across the whole file rather
        // than one endpoint at a time.
        const endpoints = ['/summary', '/trends', '/yearly', '/payment-methods', '/wealth-velocity'];

        for (const path of endpoints) {
            pool.query.mockReset();
            pool.query.mockResolvedValue({ rows: [] });
            await request(app).get(`/api/analytics${path}`);

            expect(pool.query.mock.calls.length).toBeGreaterThan(0);
            // Jest's expect takes no custom-message argument (that is vitest),
            // so unscoped queries are collected and reported by value instead.
            const unscoped = pool.query.mock.calls
                .filter(([, params]) => !Array.isArray(params) || !params.includes('user-123'))
                .map(([sql]) => `${path}: ${String(sql).replace(/\s+/g, ' ').trim().slice(0, 70)}`);
            expect(unscoped).toEqual([]);
        }
    });
});

describe('GET /api/analytics/investment-ratio', () => {
    test('counts investment-category expenses, not the holdings ledger', async () => {
        pool.query
            .mockResolvedValueOnce({ rows: [{ total: '80000' }] })
            .mockResolvedValueOnce({ rows: [{ total: '12000' }] });

        const res = await request(app).get('/api/analytics/investment-ratio');

        expect(res.body).toEqual({ invested_this_month: 12000, income_this_month: 80000, ratio_pct: 15 });
        const [incomeSql] = pool.query.mock.calls[0];
        const [investedSql] = pool.query.mock.calls[1];
        expect(incomeSql).toMatch(/'transfer'/);
        expect(investedSql).toMatch(/FROM transactions/);
        expect(investedSql).toMatch(/is_investment_category/);
        expect(investedSql).not.toMatch(/investment_transactions/);
        // Money taken back out lowers the figure; transfers and loans stay out of it.
        expect(investedSql).toMatch(/WHEN t\.type = 'expense' THEN t\.amount ELSE -t\.amount/);
        expect(investedSql).not.toMatch(/t\.type = 'expense' AND c\.is_investment_category/);
        expect(investedSql).toMatch(/personal_loan_id IS NULL/);
        expect(incomeSql).toMatch(/NOT EXISTS[\s\S]*is_investment_category = true/);
    });

    test('never reports a negative share of income when more was taken out than put in', async () => {
        pool.query
            .mockResolvedValueOnce({ rows: [{ total: '80000' }] })
            .mockResolvedValueOnce({ rows: [{ total: '-5000' }] });

        const res = await request(app).get('/api/analytics/investment-ratio');

        expect(res.body).toEqual({ invested_this_month: -5000, income_this_month: 80000, ratio_pct: 0 });
    });
});

describe('GET /api/analytics/summary — invested', () => {
    test('reports invested money separately, leaving balance and savings rate as they were', async () => {
        pool.query.mockImplementation((sql) => Promise.resolve(
            /ELSE -t\.amount/.test(sql) ? { rows: [{ total: '12000' }] }
                : /type='income'/.test(sql) ? { rows: [{ total: '80000' }] }
                    : /GROUP BY/.test(sql) ? { rows: [] }
                        : { rows: [{ total: '18500' }] }
        ));

        const res = await request(app).get('/api/analytics/summary?month=12&year=2026');

        expect(res.body.summary).toMatchObject({ total_income: 80000, total_expenses: 18500, total_invested: 12000, balance: 61500, savings_rate: 76.9 });
    });
});
