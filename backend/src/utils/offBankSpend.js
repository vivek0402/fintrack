// The one rule for "this money never moved a bank balance". Used when a new
// transaction falls back to the default bank (routes/transactions.js), when
// setting a default bank links unassigned rows (routes/accounts.js) and by
// scripts/fix-bank-account-on-cash-and-card.js.
//
// Off the bank:
//   - anything on a credit card (the card's bill payment is what hits the bank)
//   - an expense paid by cash, wallet or credit card, EXCEPT a 'Cash' nobody
//     chose. 'Cash' is the column default, so a writer that sends no method
//     stores it. Wallet or Credit Card on the same row was picked by a user.
//     Nobody chose the 'Cash' on
//       SMS and bank statement imports   source (real bank debits)
//       recurring postings               recurring_id (utils/recurringPosting.js)
//       group split shares               split_id, or the 'group-split' tag,
//                                        which stays after the group is deleted
//                                        (routes/groups.js). Not group_id: users
//                                        add their own rows to groups.
//       split-with-friends shares        expense_splits.transaction_id (routes/splits.js)
//       transfer legs                    'transfer' tag or transfer_group_id
//                                        (dropping one side corrupts the balance)
//       personal-loan legs               personal_loan_id (routes/personalLoans.js)

const OFF_BANK_METHODS = ['Cash', 'Wallet', 'Credit Card'];
const BANK_RECORD_SOURCES = ['sms', 'pdf_import'];
const NO_METHOD_TAGS = ['group-split', 'transfer'];

const sqlList = (values) => values.map(v => `'${v}'`).join(',');

// True or false, never NULL, so it is safe to negate. Tags are compared with
// && because = ANY() returns NULL when the array holds a NULL.
function offBankSpendSQL(alias = 'transactions') {
    return `(${alias}.credit_card_id IS NOT NULL OR (
        ${alias}.type = 'expense'
        AND COALESCE(${alias}.payment_method, '') IN (${sqlList(OFF_BANK_METHODS)})
        AND NOT (COALESCE(${alias}.payment_method, '') = 'Cash' AND (
            COALESCE(${alias}.source, '') IN (${sqlList(BANK_RECORD_SOURCES)})
            OR ${alias}.recurring_id IS NOT NULL
            OR ${alias}.split_id IS NOT NULL
            OR ${alias}.transfer_group_id IS NOT NULL
            OR ${alias}.personal_loan_id IS NOT NULL
            OR COALESCE(${alias}.tags, '{}') && ARRAY[${sqlList(NO_METHOD_TAGS)}]::text[]
            OR EXISTS (SELECT 1 FROM expense_splits es WHERE es.transaction_id = ${alias}.id)
        ))
    ))`;
}

// JS mirror of offBankSpendSQL. `in_expense_split` stands for the
// expense_splits lookup: a caller holding a stored row has to select it.
function isOffBankSpend(tx) {
    if (tx.credit_card_id) return true;
    if (tx.type !== 'expense' || !OFF_BANK_METHODS.includes(tx.payment_method)) return false;
    const nobodyChose = tx.payment_method === 'Cash' && !!(
        BANK_RECORD_SOURCES.includes(tx.source)
        || tx.recurring_id || tx.split_id || tx.transfer_group_id || tx.personal_loan_id
        || tx.in_expense_split
        || tx.tags?.some(tag => NO_METHOD_TAGS.includes(tag))
    );
    return !nobodyChose;
}

module.exports = { OFF_BANK_METHODS, BANK_RECORD_SOURCES, offBankSpendSQL, isOffBankSpend };
