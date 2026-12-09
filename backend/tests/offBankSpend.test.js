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

describe('offBankSpendSQL', () => {
    test('lists the same methods and sources as the JS rule, NULL-safe', () => {
        const sql = offBankSpendSQL('t');
        for (const m of OFF_BANK_METHODS) expect(sql).toContain(`'${m}'`);
        for (const s of BANK_RECORD_SOURCES) expect(sql).toContain(`'${s}'`);
        expect(sql).toContain('t.credit_card_id IS NOT NULL');
        expect(sql).toContain("COALESCE(t.payment_method, '')");
        expect(sql).toContain("COALESCE(t.source, '')");
    });

    test('defaults to the transactions table', () => {
        expect(offBankSpendSQL()).toBe(offBankSpendSQL('transactions'));
    });
});
