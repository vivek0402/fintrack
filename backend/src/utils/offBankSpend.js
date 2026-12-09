// The one rule for "this money never moved a bank balance". Used when a new
// transaction falls back to the default bank (routes/transactions.js), when
// setting a default bank links unassigned rows (routes/accounts.js) and by
// scripts/fix-bank-account-on-cash-and-card.js.
//
// Off the bank:
//   - anything on a credit card (the card's bill payment is what hits the bank)
//   - an expense paid by cash, wallet or credit card, UNLESS the row came from
//     a bank record: SMS and bank statement imports send no payment method, so
//     they are stored as the column default 'Cash' although the bank was
//     debited, OR the app posted the row itself: nobody chose its 'Cash' and we
//     don't know how it was paid. Those are
//       recurring postings      recurring_id (utils/recurringPosting.js)
//       group split shares      split_id, or the 'group-split' tag, which stays
//                               after the group is deleted (routes/groups.js).
//                               Not group_id: users add their own rows to groups.
//       split-with-friends      expense_splits.transaction_id (routes/splits.js)

const OFF_BANK_METHODS = ['Cash', 'Wallet', 'Credit Card'];
const BANK_RECORD_SOURCES = ['sms', 'pdf_import'];
const GROUP_SPLIT_TAG = 'group-split';

const sqlList = (values) => values.map(v => `'${v}'`).join(',');

// True or false, never NULL, so it is safe to negate.
function offBankSpendSQL(alias = 'transactions') {
    return `(${alias}.credit_card_id IS NOT NULL OR (
        ${alias}.type = 'expense'
        AND COALESCE(${alias}.payment_method, '') IN (${sqlList(OFF_BANK_METHODS)})
        AND COALESCE(${alias}.source, '') NOT IN (${sqlList(BANK_RECORD_SOURCES)})
        AND ${alias}.recurring_id IS NULL
        AND ${alias}.split_id IS NULL
        AND NOT ('${GROUP_SPLIT_TAG}' = ANY(COALESCE(${alias}.tags, '{}')))
        AND NOT EXISTS (SELECT 1 FROM expense_splits es WHERE es.transaction_id = ${alias}.id)
    ))`;
}

// JS mirror of offBankSpendSQL. `in_expense_split` stands for the
// expense_splits lookup: a caller holding a stored row has to select it.
function isOffBankSpend({ type, payment_method, credit_card_id, source, recurring_id, split_id, tags, in_expense_split }) {
    if (credit_card_id) return true;
    const autoPosted = !!(recurring_id || split_id || in_expense_split || tags?.includes(GROUP_SPLIT_TAG));
    return type === 'expense'
        && OFF_BANK_METHODS.includes(payment_method)
        && !BANK_RECORD_SOURCES.includes(source)
        && !autoPosted;
}

module.exports = { OFF_BANK_METHODS, BANK_RECORD_SOURCES, offBankSpendSQL, isOffBankSpend };
