const { OFF_BANK_METHODS, BANK_RECORD_SOURCES, isOffBankSpend, offBankSpendSQL } = require('../src/utils/offBankSpend');

const row = (o) => ({ type: 'expense', payment_method: 'UPI', credit_card_id: null, source: 'manual', ...o });

describe('isOffBankSpend', () => {
    test.each(['Cash', 'Wallet', 'Credit Card'])('a typed-in %s expense never touched the bank', (payment_method) => {
        expect(isOffBankSpend(row({ payment_method }))).toBe(true);
    });

    test.each(['sms', 'pdf_import'])('a %s expense stored as Cash is a real bank debit', (source) => {
        expect(isOffBankSpend(row({ payment_method: 'Cash', source }))).toBe(false);
    });

    test('anything on a credit card is off the bank, whatever its type or source', () => {
        expect(isOffBankSpend(row({ credit_card_id: 3 }))).toBe(true);
        expect(isOffBankSpend(row({ type: 'income', credit_card_id: 3 }))).toBe(true);
        expect(isOffBankSpend(row({ source: 'sms', credit_card_id: 3 }))).toBe(true);
    });

    test('bank methods and income stay on the bank', () => {
        expect(isOffBankSpend(row({}))).toBe(false);
        expect(isOffBankSpend(row({ type: 'income', payment_method: 'Cash' }))).toBe(false);
    });

    test('a missing payment method is not off-bank; a missing source is not a bank record', () => {
        expect(isOffBankSpend(row({ payment_method: null }))).toBe(false);
        expect(isOffBankSpend(row({ payment_method: undefined }))).toBe(false);
        expect(isOffBankSpend(row({ payment_method: 'Cash', source: null }))).toBe(true);
    });
});

describe('auto-posted rows: nobody chose their Cash', () => {
    const markers = [
        ['a recurring posting', { recurring_id: 'r1' }],
        ['a group split share', { split_id: 4 }],
        ['a group split share whose group was deleted', { tags: ['group-split'] }],
        ['a split-with-friends share', { in_expense_split: true }],
        ['a tagged transfer leg', { tags: ['transfer'] }],
        ['a grouped transfer leg', { transfer_group_id: 'g1' }],
        ['a personal-loan leg', { personal_loan_id: 'l1' }],
        ['an SMS import', { source: 'sms' }],
        ['a bank statement import', { source: 'pdf_import' }],
    ];

    test.each(markers)('%s may be on the bank', (_name, marker) => {
        expect(isOffBankSpend(row({ payment_method: 'Cash', ...marker }))).toBe(false);
    });

    test.each(markers)('%s on a credit card is still off the bank', (_name, marker) => {
        expect(isOffBankSpend(row({ credit_card_id: 3, ...marker }))).toBe(true);
    });

    test.each(markers)('%s with Wallet or Credit Card was picked by a user: off the bank', (_name, marker) => {
        expect(isOffBankSpend(row({ payment_method: 'Wallet', ...marker }))).toBe(true);
        expect(isOffBankSpend(row({ payment_method: 'Credit Card', ...marker }))).toBe(true);
    });

    test('sms + Wallet and recurring + Wallet are off the bank', () => {
        expect(isOffBankSpend(row({ source: 'sms', payment_method: 'Wallet' }))).toBe(true);
        expect(isOffBankSpend(row({ recurring_id: 'r1', payment_method: 'Wallet' }))).toBe(true);
    });

    test('a group alone is no marker: users add their own transactions to groups', () => {
        expect(isOffBankSpend(row({ payment_method: 'Cash', group_id: 2, tags: ['food'] }))).toBe(true);
    });

    test('the SQL looks at the same markers', () => {
        const sql = offBankSpendSQL('t');
        expect(sql).toContain('t.recurring_id IS NOT NULL');
        expect(sql).toContain('t.split_id IS NOT NULL');
        expect(sql).toContain("COALESCE(t.tags, '{}') && ARRAY['group-split','transfer']::text[]");
        expect(sql).toContain('t.transfer_group_id IS NOT NULL');
        expect(sql).toContain('t.personal_loan_id IS NOT NULL');
        // = ANY() over an array holding a NULL is NULL, which would poison NOT (...)
        expect(sql).not.toContain('ANY(');
        expect(sql).toContain('EXISTS (SELECT 1 FROM expense_splits es WHERE es.transaction_id = t.id)');
        expect(sql).not.toMatch(/\bgroup_id\b/);
    });
});

describe('offBankSpendSQL', () => {
    test('lists the same methods and sources as the JS rule, NULL-safe', () => {
        const sql = offBankSpendSQL('t');
        for (const m of OFF_BANK_METHODS) expect(sql).toContain(`'${m}'`);
        for (const s of BANK_RECORD_SOURCES) expect(sql).toContain(`'${s}'`);
        expect(sql).toContain('t.credit_card_id IS NOT NULL');
        expect(sql).toContain("COALESCE(t.payment_method, '')");
        expect(sql).toContain("COALESCE(t.source, '')");
        expect(sql).toContain("COALESCE(t.payment_method, '') = 'Cash'");
    });

    test('defaults to the transactions table', () => {
        expect(offBankSpendSQL()).toBe(offBankSpendSQL('transactions'));
    });
});
