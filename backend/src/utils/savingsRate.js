// SQL fragment: true when a row counts as real spending or real income -- not
// money moving into or out of investments, not a goal contribution, not a
// personal loan, not an internal transfer. Investment-category rows are out
// whatever their type (buying is not spending, selling is not income); the goal
// exclusion is expense-only. Safe in WHERE clauses selecting both types.
function nonSpendingExclusionSQL(alias = 'transactions') {
    return `NOT EXISTS (SELECT 1 FROM categories cat WHERE cat.id = ${alias}.category_id AND cat.is_investment_category = true)
    AND NOT (${alias}.type = 'expense' AND ${alias}.goal_id IS NOT NULL)
    AND ${alias}.personal_loan_id IS NULL
    AND NOT (COALESCE(${alias}.tags, '{}') && ARRAY['transfer','credit_card_payment']::text[])`;
}

// The "Invested" figure: money put into investments minus money taken back out,
// so it can be negative. The query must join categories as `c`.
const netInvestedSumSQL = (alias = 't') =>
    `COALESCE(SUM(CASE WHEN ${alias}.type = 'expense' THEN ${alias}.amount ELSE -${alias}.amount END), 0)`;
const investmentFlowSQL = (alias = 't') => `c.is_investment_category = true
    AND ${alias}.personal_loan_id IS NULL
    AND NOT (COALESCE(${alias}.tags, '{}') && ARRAY['transfer','credit_card_payment']::text[])`;

// JS mirror of netInvestedSumSQL over investmentFlowSQL, for fetched rows.
function netInvestedAmount(rows) {
    return rows.reduce((sum, tx) => {
        const tags = tx.tags || [];
        if (!tx.is_investment_category || tx.personal_loan_id
            || tags.includes('transfer') || tags.includes('credit_card_payment')) return sum;
        return sum + (tx.type === 'expense' ? 1 : -1) * parseFloat(tx.amount);
    }, 0);
}

// JS-side mirror for code paths that fetch full transaction rows and reduce
// in JS instead of aggregating in SQL. Requires the row to include
// `is_investment_category` (join categories and select it) alongside the
// existing `tags`/`goal_id` columns transactions already have.
function isNonSavingsExpense(tx) {
    if (tx.type !== 'expense') return false;
    if (tx.is_investment_category) return false;
    if (tx.goal_id) return false;
    if (tx.personal_loan_id) return false;
    const tags = tx.tags || [];
    if (tags.includes('transfer') || tags.includes('credit_card_payment')) return false;
    return true;
}

// Symmetric income-side check: real income, not money coming back from an
// investment and not an internal transfer. Needs `is_investment_category` too.
function isRealIncome(tx) {
    if (tx.type !== 'income') return false;
    if (tx.is_investment_category) return false;
    if (tx.personal_loan_id) return false;
    const tags = tx.tags || [];
    if (tags.includes('transfer') || tags.includes('credit_card_payment')) return false;
    return true;
}

module.exports = { nonSpendingExclusionSQL, netInvestedSumSQL, investmentFlowSQL, netInvestedAmount, isNonSavingsExpense, isRealIncome };
