jest.mock('../src/db/pool', () => ({ query: jest.fn(), connect: jest.fn() }));

const pool = require('../src/db/pool');
const { offBankSpendSQL } = require('../src/utils/offBankSpend');
const { UNLINKED_POSTING_MATCH_SQL } = require('../scripts/repair-recurring-anchors');
const { parseArgs, buildPlan, formatPlan, applyPlan, main, CANDIDATES_SQL } = require('../scripts/fix-bank-account-on-cash-and-card');

const rows = [
    { id: 'a', user_id: 'u1', email: 'v@x.in', amount: '120', payment_method: 'Cash', credit_card_id: null, account_id: 1, account_name: 'HDFC Savings' },
    { id: 'b', user_id: 'u1', email: 'v@x.in', amount: '2400.50', payment_method: 'Credit Card', credit_card_id: 3, account_id: 1, account_name: 'HDFC Savings' },
    { id: 'c', user_id: 'u1', email: 'v@x.in', amount: '80', payment_method: 'UPI', credit_card_id: 3, account_id: 2, account_name: 'ICICI' },
];

describe('fix-bank-account-on-cash-and-card', () => {
    test('parses flags and rejects junk', () => {
        expect(parseArgs([])).toEqual({ apply: false, json: false, user: null, exclude: new Set() });
        expect(parseArgs(['--apply', '--json']).apply).toBe(true);
        expect(() => parseArgs(['--user', 'nope'])).toThrow();
        expect(() => parseArgs(['--force'])).toThrow();
    });

    test('plans totals by kind and each account\'s balance increase', () => {
        const plan = buildPlan(rows);
        expect(plan.total).toBe(3);
        expect(plan.byKind).toEqual({ Cash: { count: 1, total: 120 }, 'Credit card': { count: 2, total: 2480.5 } });
        expect(plan.accounts).toEqual([
            expect.objectContaining({ account_name: 'HDFC Savings', count: 2, increase: 2520.5 }),
            expect.objectContaining({ account_name: 'ICICI', count: 1, increase: 80 }),
        ]);
        expect(formatPlan(plan, { apply: false })).toContain('DRY RUN, nothing changed.');
        expect(formatPlan(buildPlan([]), { apply: false })).toContain('Nothing to do');
    });

    test('only targets expenses, never transfers, card-payment legs, goals or loans', () => {
        expect(CANDIDATES_SQL).toContain("t.type = 'expense'");
        expect(CANDIDATES_SQL).toContain('t.transfer_group_id IS NULL');
        expect(CANDIDATES_SQL).toContain("ARRAY['transfer','credit_card_payment']");
        expect(CANDIDATES_SQL).toContain('t.goal_id IS NULL');
        expect(CANDIDATES_SQL).toContain('t.personal_loan_id IS NULL');
    });

    test('picks rows with the same off-bank rule the app uses', () => {
        expect(CANDIDATES_SQL).toContain(`AND ${offBankSpendSQL('t')}`);
    });

    test('--apply rolls back unless exactly the planned rows change', async () => {
        const calls = [];
        const client = { query: jest.fn(async (sql) => { calls.push(sql); return sql.startsWith('UPDATE') ? { rowCount: 2 } : {}; }), release: jest.fn() };
        const pool = { connect: jest.fn().mockResolvedValue(client) };
        await expect(applyPlan(pool, buildPlan(rows))).rejects.toThrow('Rolled back');
        expect(calls).toContain('ROLLBACK');
        expect(calls).not.toContain('COMMIT');
        expect(client.release).toHaveBeenCalled();
    });

    test('--apply commits when every planned row changes', async () => {
        const calls = [];
        const client = { query: jest.fn(async (sql) => { calls.push(sql); return sql.startsWith('UPDATE') ? { rowCount: 3 } : {}; }), release: jest.fn() };
        const pool = { connect: jest.fn().mockResolvedValue(client) };
        await expect(applyPlan(pool, buildPlan(rows))).resolves.toBe(3);
        expect(calls).toContain('COMMIT');
    });

    test('skips old recurring postings that have no recurring_id, matched like the anchor repair does', () => {
        expect(UNLINKED_POSTING_MATCH_SQL).toContain('t.amount = r.amount');
        expect(UNLINKED_POSTING_MATCH_SQL).toContain('t.description = r.description');
        expect(CANDIDATES_SQL).toContain('FROM recurring_transactions r');
        expect(CANDIDATES_SQL).toContain(UNLINKED_POSTING_MATCH_SQL);
        // only a defaulted 'Cash': a card or a picked method is still repaired
        expect(CANDIDATES_SQL).toMatch(/NOT \(t\.credit_card_id IS NULL\s+AND t\.payment_method IS NOT DISTINCT FROM 'Cash'\s+AND EXISTS/);
    });
});

describe('dry run listing and --exclude', () => {
    const A = '11111111-1111-1111-1111-111111111111';
    const B = '22222222-2222-2222-2222-222222222222';
    const listed = [
        { ...rows[0], id: A, date: '2026-01-05', description: 'Auto fare' },
        { ...rows[1], id: B, date: '2026-02-01', description: 'Shoes' },
    ];

    test('lists every row it would change, and says what to look for', () => {
        const many = Array.from({ length: 60 }, (_, i) => ({ ...listed[0], id: `row-${i}` }));
        const text = formatPlan(buildPlan(many), { apply: false });
        for (const r of many) expect(text).toContain(r.id);

        const line = formatPlan(buildPlan(listed), { apply: false }).split('\n').find(l => l.includes(B));
        for (const part of ['2026-02-01', '₹2,400.50', 'Credit Card', 'Shoes', 'HDFC Savings']) expect(line).toContain(part);
        expect(text).toContain('rent, subscriptions and anything that really left the bank');
    });

    test('parses --exclude and rejects anything that is not an id', () => {
        expect(parseArgs([`--exclude=${A},${B}`]).exclude).toEqual(new Set([A, B]));
        expect(parseArgs(['--exclude', A]).exclude).toEqual(new Set([A]));
        expect(() => parseArgs(['--exclude=nope'])).toThrow();
        expect(() => parseArgs(['--exclude='])).toThrow();
    });

    describe('main', () => {
        let log, client;
        beforeEach(() => {
            log = jest.spyOn(console, 'log').mockImplementation(() => {});
            client = { query: jest.fn(async () => ({ rowCount: 1 })), release: jest.fn() };
            pool.query.mockReset().mockResolvedValue({ rows: listed });
            pool.connect.mockReset().mockResolvedValue(client);
        });
        afterEach(() => log.mockRestore());
        const printed = () => log.mock.calls.map(c => c.join(' ')).join('\n');

        test('a dry run leaves the excluded row out and writes nothing', async () => {
            await main([`--exclude=${A}`]);
            expect(printed()).toContain(B);
            expect(printed()).not.toContain('Auto fare');
            expect(printed()).toContain('Kept on the bank by --exclude: 1');
            expect(pool.connect).not.toHaveBeenCalled();
        });

        test('--apply changes only the rows that were not excluded', async () => {
            await main(['--apply', `--exclude=${A}`]);
            const update = client.query.mock.calls.find(([sql]) => sql.startsWith('UPDATE'));
            expect(update[1]).toEqual([[B]]);
        });

        test('--apply refuses an excluded id that is not in the list, so a typo cannot slip through', async () => {
            await expect(main(['--apply', '--exclude=33333333-3333-3333-3333-333333333333'])).rejects.toThrow('not in the list');
            expect(pool.connect).not.toHaveBeenCalled();
        });
    });
});
