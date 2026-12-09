process.env.JWT_SECRET = 'test-secret';

// Selling an investment is not income. Every place that sums income has to
// leave investment-category rows out, including the ones with their own SQL.

jest.mock('../src/db/pool', () => ({ query: jest.fn(), connect: jest.fn() }));
jest.mock('../src/middleware/auth', () => (req, res, next) => {
    req.user = { id: 'user-123', email: 'test@example.com' };
    next();
});
jest.mock('../src/utils/ai', () => ({ aiComplete: jest.fn() }));
jest.mock('../src/utils/gemini', () => ({ getVisionModel: jest.fn() }));

const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const request = require('supertest');
const pool = require('../src/db/pool');
const { aiComplete } = require('../src/utils/ai');
const { computeDtiBreakdown } = require('../src/routes/debt');
const { getRollingIncomeAverage } = require('../src/services/behaviorAnalysis');

const app = express();
app.use(express.json());
app.use('/api/ai', require('../src/routes/ai'));
app.use('/api/recurring', require('../src/routes/recurring'));

const EXCLUDED = /NOT EXISTS \(SELECT 1 FROM categories cat[\s\S]*is_investment_category = true\)/;
const sqls = () => pool.query.mock.calls.map(([sql]) => String(sql));
const incomeSqls = () => sqls().filter(s => /type\s*=\s*'income'/.test(s));

beforeEach(() => {
    pool.query.mockReset();
    pool.query.mockResolvedValue({ rows: [] });
    aiComplete.mockReset();
    aiComplete.mockResolvedValue('{}');
});

test('debt-to-income income', async () => {
    pool.query.mockResolvedValueOnce({ rows: [{ total: '0' }] });
    await computeDtiBreakdown('user-123');
    expect(incomeSqls()[0]).toMatch(EXCLUDED);
});

test('rolling income average', async () => {
    const query = jest.fn().mockResolvedValue({ rows: [{ total: '0', months_with_activity: '0' }] });
    await getRollingIncomeAverage(query, 'user-123');
    expect(query.mock.calls[0][0]).toMatch(EXCLUDED);
});

test('salary detection never sees a sale', async () => {
    await request(app).get('/api/ai/salary-intelligence?force=1');
    expect(incomeSqls()).toHaveLength(2);
    for (const sql of incomeSqls()) expect(sql).toMatch(EXCLUDED);
});

test('chat leaves sales out of monthly income and names them as taken out', async () => {
    pool.query.mockImplementation((sql) => Promise.resolve(/LIMIT 200/.test(sql)
        ? { rows: [{ date: new Date('2026-12-01'), amount: '5000', type: 'income', description: 'Sold Reliance', category: 'Investments', is_investment_category: true }] }
        : { rows: [] }));
    aiComplete.mockResolvedValue('ok');

    await request(app).post('/api/ai/chat').send({ message: 'hi' });

    const summary = sqls().find(s => /month_label/.test(s));
    expect(summary).toMatch(/t\.type = 'expense' OR \(/);
    expect(summary).toMatch(EXCLUDED);
    const prompt = aiComplete.mock.calls[0][1][0].content;
    expect(prompt).toMatch(/taken out of investments \| Investments \| ₹5000/);
});

test('recurring list says which schedules are investments', async () => {
    await request(app).get('/api/recurring');
    expect(sqls().at(-1)).toMatch(/c\.is_investment_category/);
});

// index.js starts the server and the other AI routes need a lot of set-up, so
// this reads the source: an income query must carry the shared exclusion.
test.each(['index.js', 'routes/ai.js', 'routes/debt.js', 'routes/planning.js', 'routes/analytics.js', 'services/behaviorAnalysis.js'])(
    '%s has no income query without the exclusion', (file) => {
        const src = fs.readFileSync(path.join(__dirname, '..', 'src', file), 'utf8');
        const queries = src.match(/`[^`]*?(?:\$\{[^}]*\}[^`]*?)*`/g) || [];
        const unguarded = queries.filter(q =>
            /FROM transactions/.test(q) && /type\s*=\s*'income'/.test(q)
            && !/nonSpendingExclusionSQL/.test(q)
            && !/account_id = a\.id/.test(q)); // bank balances do include sale money
        expect(unguarded).toEqual([]);
    });
