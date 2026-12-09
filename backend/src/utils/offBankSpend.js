// The one rule for "this money never moved a bank balance". Used when a new
// transaction falls back to the default bank (routes/transactions.js), when
// setting a default bank links unassigned rows (routes/accounts.js) and by
// scripts/fix-bank-account-on-cash-and-card.js.
//
// Off the bank:
//   - anything on a credit card (the card's bill payment is what hits the bank)
//   - an expense paid by cash, wallet or credit card, UNLESS the row came from
//     a bank record: SMS and bank statement imports send no payment method, so
//     they are stored as the column default 'Cash' although the bank was debited

const OFF_BANK_METHODS = ['Cash', 'Wallet', 'Credit Card'];
const BANK_RECORD_SOURCES = ['sms', 'pdf_import'];

const sqlList = (values) => values.map(v => `'${v}'`).join(',');

// True or false, never NULL, so it is safe to negate.
function offBankSpendSQL(alias = 'transactions') {
    return `(${alias}.credit_card_id IS NOT NULL OR (
        ${alias}.type = 'expense'
        AND COALESCE(${alias}.payment_method, '') IN (${sqlList(OFF_BANK_METHODS)})
        AND COALESCE(${alias}.source, '') NOT IN (${sqlList(BANK_RECORD_SOURCES)})
    ))`;
}

// JS mirror of offBankSpendSQL, for a row that is about to be written.
function isOffBankSpend({ type, payment_method, credit_card_id, source }) {
    if (credit_card_id) return true;
    return type === 'expense'
        && OFF_BANK_METHODS.includes(payment_method)
        && !BANK_RECORD_SOURCES.includes(source);
}

module.exports = { OFF_BANK_METHODS, BANK_RECORD_SOURCES, offBankSpendSQL, isOffBankSpend };
