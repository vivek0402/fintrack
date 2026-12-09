process.env.JWT_SECRET = 'test-secret';

// Buying an investment is not spending. Totals fed to the notifications and the
// AI leave it out, and show net invested as its own figure.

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

const app = express();
app.use(express.json());
app.use('/api/ai', require('../src/routes/ai'));

const EXCLUDED = /NOT EXISTS \(SELECT 1 FROM categories cat[\s\S]*is_investment_category = true\)/;
const INVESTED = /ELSE -t\.amount END[\s\S]*c\.is_investment_category = true/;
const sqls = () => pool.query.mock.calls.map(([sql]) => String(sql));
const prompt = () => aiComplete.mock.calls[0][1].map(m => m.content).join('\n');
// Answers each query with the rows of the first pattern its SQL matches.
const answer = (...routes) => pool.query.mockImplementation((sql) =>
    Promise.resolve({ rows: routes.find(([re]) => re.test(sql))?.[1] || [] }));

beforeEach(() => {
    pool.query.mockReset();
    pool.query.mockResolvedValue({ rows: [] });
    aiComplete.mockReset();
    aiComplete.mockResolvedValue('{}');
});

// index.js starts the server and its crons are not exported, so this reads the
// source: a spending query must carry the shared exclusion.
test.each(['index.js', 'routes/ai.js'])('%s has no spending query without the exclusion', (file) => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'src', file), 'utf8');
    const queries = src.match(/`[^`]*?(?:\$\{[^}]*\}[^`]*?)*`/g) || [];
    const unguarded = queries.filter(q =>
        /FROM transactions/.test(q) && /type\s*=\s*'expense'/.test(q)
        && !/nonSpendingExclusionSQL/.test(q)
        && !/is_investment_category = true/.test(q)); // reports investing itself
    expect(unguarded).toEqual([]);
});

describe('chat', () => {
    const month = (label, iso) => ({ month_label: label, month: new Date(iso) });
    const chat = () => request(app).post('/api/ai/chat').send({ message: 'hi' });
    beforeEach(() => aiComplete.mockResolvedValue('ok'));

    test('keeps uncategorised transactions in the summary and the recent list', async () => {
        await chat();

        for (const marker of [/month_label[\s\S]*SUM\(t\.amount\) AS total/, /LIMIT 200/]) {
            const sql = sqls().find(s => marker.test(s));
            expect(sql).toMatch(/LEFT JOIN categories c/);
            expect(sql).toMatch(/COALESCE\(c\.name, 'Uncategorized'\) AS category/);
        }
    });

    test('leaves investment purchases out of monthly expenses', async () => {
        await chat();

        const summary = sqls().find(s => /SUM\(t\.amount\) AS total/.test(s) && /month_label/.test(s));
        expect(summary).toMatch(EXCLUDED);
        expect(summary).not.toMatch(/t\.type = 'expense' OR/);
    });

    test('shows net invested on its own line, newest month first, sales negative', async () => {
        answer(
            [INVESTED, [
                { ...month('December  2026', '2026-12-01'), category: 'Mutual Funds', total: '-20000' },
                { ...month('October   2026', '2026-10-01'), category: 'Mutual Funds', total: '5000' },
                { ...month('October   2026', '2026-10-01'), category: 'Stocks', total: '1000' },
            ]],
            [/month_label/, [
                { ...month('November  2026', '2026-11-01'), type: 'expense', category: 'Food', total: '700' },
            ]],
        );

        await chat();

        const text = prompt();
        expect(text).toMatch(/### December +2026\nTotal Income: ₹0\nTotal Expenses: ₹0\nNet invested[^\n]*: -₹20000 \(Mutual Funds: -₹20000\)/);
        expect(text).toMatch(/### November +2026\nTotal Income: ₹0\nTotal Expenses: ₹700\nNet invested[^\n]*: ₹0\n/);
        expect(text).toMatch(/### October +2026[\s\S]*Net invested[^\n]*: ₹6000 \(Mutual Funds: ₹5000, Stocks: ₹1000\)/);
        expect(text.indexOf('### December')).toBeLessThan(text.indexOf('### November'));
        expect(text.indexOf('### November')).toBeLessThan(text.indexOf('### October'));
    });

    test('names a purchase in the recent list as money put into investments', async () => {
        answer([/LIMIT 200/, [{ date: new Date('2026-12-01'), amount: '5000', type: 'expense', description: 'SIP', category: 'Mutual Funds', is_investment_category: true }]]);

        await chat();

        expect(prompt()).toMatch(/put into investments \| Mutual Funds \| ₹5000/);
    });
});

test('salary intelligence leaves purchases out of spending and reports net invested', async () => {
    answer(
        [INVESTED, [{ total: '-4000' }]],
        [/type = 'income'/, [{ amount: '80000', description: 'Salary', date: '2026-12-01' }]],
    );

    await request(app).get('/api/ai/salary-intelligence?force=1');

    const spending = sqls().find(s => /t\.type = 'expense'\s+AND EXTRACT/.test(s));
    expect(spending).toMatch(EXCLUDED);
    expect(prompt()).toMatch(/"netInvested":-4000/);
});

test('salary allocation keeps purchases out of expenses and adds net invested per month', async () => {
    answer(
        [INVESTED, [
            { month: new Date('2026-11-15'), total: '10000' },
            { month: new Date('2026-12-15'), total: '-3000' },
        ]],
        [/monthly_category_totals/, [
            { month: new Date('2026-11-15'), type: 'expense', category_name: 'Food', total: '900' },
        ]],
    );

    await request(app).post('/api/ai/salary-allocation?force=1');

    const stats = sqls().find(s => /monthly_category_totals/.test(s));
    expect(stats).toMatch(EXCLUDED);
    expect(stats).not.toMatch(/t\.type = 'expense' OR/);
    // A row cap would silently drop categories from the monthly totals.
    expect(stats).not.toMatch(/LIMIT/);
    expect(prompt()).toContain('{"month":"2026-11","income":0,"expenses":900,"netInvested":10000}');
    expect(prompt()).toContain('{"month":"2026-12","income":0,"expenses":0,"netInvested":-3000}');
});

test('affordability balance takes invested money off, and puts sale money back', async () => {
    const row = (type, amount, is_investment_category = false) => ({ type, amount, is_investment_category, tags: [] });
    answer([/FROM transactions t/, [
        row('income', '1000'), row('expense', '1200'), row('expense', '100', true), row('income', '600', true),
    ]]);

    await request(app).post('/api/ai/afford').send({ query: 'a phone?' });

    expect(prompt()).toMatch(/"totalIncome":1000,"totalExpenses":1200,"netInvested":-500/);
    expect(prompt()).toMatch(/"balance":300/);
});
