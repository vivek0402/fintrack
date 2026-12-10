// Writing, editing and removing buy/sell ledger rows and the bank transactions
// linked to them. Every function taking `client` must run inside the caller's
// DB transaction.
const { weightedAverageBuy } = require('./investmentMath');

const round2 = n => Math.round(n * 100 * (1 + Number.EPSILON)) / 100;
// Unit prices (NAV, share price, average cost) are NUMERIC(15,4); money is 2 dp.
const round4 = n => Math.round(n * 10000 * (1 + Number.EPSILON)) / 10000;
// investments.units is NUMERIC(20,6); round first so the holding, the ledger and
// the money all agree (and 0.0000001 units is rejected as zero).
const roundUnits = n => Math.round(parseFloat(n) * 1e6) / 1e6;

// Limits of the columns these values land in: transactions.amount is
// NUMERIC(12,2), units NUMERIC(20,6), unit prices NUMERIC(15,4).
const TOO_LARGE = 'That amount is too large.';
const MAX_AMOUNT = 9999999999.99;
const amountTooLarge = n => !(parseFloat(n) <= MAX_AMOUNT);
// True when units, a unit price, or units x price would not fit.
const holdingTooLarge = (units, ...prices) => {
    const u = roundUnits(units);
    return !(u < 1e14) || prices.some(p => !(parseFloat(p) < 1e11) || amountTooLarge(u * parseFloat(p)));
};

// The price that goes into the cost basis. A buy's bank amount can differ from
// units x typed price (fees, rounding): from 0.50 up, what was paid wins.
// shortcut: the price is stored to 4 dp, so units x cost can differ from the amount by a paisa; store the paid total if that ever matters.
function costPriceOf(amount, units, typedPrice) {
    const u = roundUnits(units);
    const typed = parseFloat(typedPrice);
    if (Math.abs(round2(parseFloat(amount) - u * typed)) < 0.5) return typed;
    return round4(parseFloat(amount) / u);
}

// What the holding looks like if the first of `entries` is removed or repriced.
// `entries` are that ledger row and every later one on the holding, oldest
// first. We start from the average recorded before it and apply the later ones
// again, so sales in between don't skew the result. { ok: false } when removing
// a buy would leave a sale, or the holding, with fewer than 0 units.
function replayLedger(currentUnits, currentAvg, entries, { remove = false, price } = {}) {
    const [target, ...later] = entries;
    const signed = e => (e.transaction_type === 'sell' ? -1 : 1) * roundUnits(e.units);
    const removingBuy = remove && target.transaction_type === 'buy';

    let units = roundUnits(currentUnits - entries.reduce((sum, e) => sum + signed(e), 0));
    let avg = Number(target.avg_price_before ?? currentAvg);
    let short = false;
    const updates = [];

    const apply = (e, unitPrice) => {
        if (units < 0) { short = true; units = 0; }
        if (e.transaction_type === 'sell') {
            units = roundUnits(units - roundUnits(e.units));
        } else {
            const next = weightedAverageBuy(units, avg, roundUnits(e.units), Number(unitPrice));
            units = roundUnits(next.newUnits);
            avg = round4(next.newPrice);
        }
        if (units < 0) { short = true; units = 0; }
    };

    if (!remove) apply(target, price);
    for (const e of later) {
        updates.push({ id: e.id, avg_price_before: avg });
        apply(e, e.price_per_unit);
    }

    const finalUnits = remove ? roundUnits(currentUnits - signed(target)) : roundUnits(currentUnits);
    if (removingBuy && (short || finalUnits < 0)) return { ok: false };
    return { ok: true, units: Math.max(finalUnits, 0), avg, updates };
}

// Records a buy on the user's holding of this type with this name (or ticker/
// folio), in any case, even one sold down to 0 units; creates it when there is
// none. Weighted average, a 'buy' ledger row with its avg_price_before, and
// serialised per holding so two requests cannot both create one. `costPrice`
// goes into the average, `currentPrice` becomes the holding's current price.
async function buyIntoHolding(client, { userId, type, name, ticker, units, costPrice, currentPrice, date, accountLabel, notes }) {
    name = name.trim();
    ticker = typeof ticker === 'string' && ticker.trim() ? ticker.trim() : null;
    // A mutual-fund folio holds several schemes, so only stocks etc. may merge on ticker.
    // Always name first, then ticker: one fixed order cannot deadlock.
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`${userId}:${type}:name:${name.toLowerCase()}`]);
    if (ticker) await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`${userId}:${type}:ticker:${ticker.toLowerCase()}`]);

    const { rows: [row] } = await client.query(
        `SELECT * FROM investments WHERE user_id = $1 AND type = $2 AND (LOWER(TRIM(name)) = LOWER($3) OR ($4::text IS NOT NULL AND $2 <> 'mutual_fund' AND LOWER(TRIM(ticker_or_folio)) = LOWER($4))) ORDER BY units DESC, created_at LIMIT 1 FOR UPDATE`,
        [userId, type, name, ticker]
    );
    const boughtUnits = roundUnits(units);
    let investment, avgBefore = costPrice, isNewHolding = !row;
    if (row) {
        avgBefore = row.purchase_price_per_unit; // may hold 0 units (sold out)
        const { newUnits, newPrice } = weightedAverageBuy(roundUnits(row.units), Number(row.purchase_price_per_unit), boughtUnits, Number(costPrice));
        investment = (await client.query(
            `UPDATE investments SET units = $1, purchase_price_per_unit = $2, current_nav_or_price = $3,
                purchase_date = LEAST(purchase_date, $4::date), updated_at = NOW() WHERE id = $5 RETURNING *`,
            [roundUnits(newUnits), round4(newPrice), currentPrice, date, row.id]
        )).rows[0];
    } else {
        investment = (await client.query(
            `INSERT INTO investments (user_id, type, name, ticker_or_folio, units, purchase_price_per_unit, current_nav_or_price, purchase_date, account_label, notes, price_source)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'manual') RETURNING *`,
            [userId, type, name, ticker, boughtUnits, costPrice, currentPrice, date, accountLabel || null, notes || null]
        )).rows[0];
    }
    const ledgerId = await insertLedgerEntry(client, {
        investmentId: investment.id, userId, type: 'buy', units: boughtUnits, price: costPrice, date, notes, avgBefore,
    });
    return { investment, isNewHolding, ledgerId };
}

async function insertLedgerEntry(client, { investmentId, userId, type, units, price, date, notes, avgBefore }) {
    const { rows } = await client.query(
        `INSERT INTO investment_transactions (investment_id, user_id, transaction_type, units, price_per_unit, transaction_date, notes, avg_price_before)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
        [investmentId, userId, type, units, price, date, notes || null, avgBefore]
    );
    return rows[0].id;
}

// The user's investment category, created if missing: a linked row without one
// would count as ordinary spending or income.
async function ensureInvestmentCategory(client, userId) {
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`invcat:${userId}`]);
    const flagged = await client.query(
        `SELECT id FROM categories WHERE user_id = $1 AND is_investment_category = true ORDER BY (name = 'Investments') DESC, created_at LIMIT 1`,
        [userId]
    );
    if (flagged.rows.length) return flagged.rows[0].id;

    const named = await client.query(
        `UPDATE categories SET is_investment_category = true
         WHERE id = (SELECT id FROM categories WHERE user_id = $1 AND LOWER(name) = 'investments' LIMIT 1)
         RETURNING id`,
        [userId]
    );
    if (named.rows.length) return named.rows[0].id;

    // is_default, like the one seeded at signup, so it can't be deleted.
    const created = await client.query(
        `INSERT INTO categories (user_id, name, icon, color, is_default, is_investment_category)
         VALUES ($1, 'Investments', '📈', '#059669', true, true) RETURNING id`,
        [userId]
    );
    return created.rows[0].id;
}

async function insertLinkedTransaction(client, { userId, type, amount, description, date, accountId, ledgerId }) {
    const categoryId = await ensureInvestmentCategory(client, userId);
    const { rows } = await client.query(
        `INSERT INTO transactions (user_id, category_id, type, amount, description, date, account_id, payment_method, investment_transaction_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'UPI', $8) RETURNING *`,
        [userId, categoryId, type, amount, description.slice(0, 255), date, accountId, ledgerId]
    );
    return rows[0];
}

// Locks the holding and the ledger row, and returns them with every later entry.
// Holding first: changing one entry rewrites later ones, so two requests on the
// same holding would deadlock if each locked its own ledger row first.
async function lockLedgerEntry(client, userId, ledgerId) {
    const { rows: [ref] } = await client.query(
        'SELECT investment_id FROM investment_transactions WHERE id = $1 AND user_id = $2',
        [ledgerId, userId]
    );
    if (!ref) return null;
    const { rows: [holding] } = await client.query(
        'SELECT * FROM investments WHERE id = $1 AND user_id = $2 FOR UPDATE',
        [ref.investment_id, userId]
    );
    const { rows: [entry] } = await client.query(
        'SELECT * FROM investment_transactions WHERE id = $1 AND user_id = $2 FOR UPDATE',
        [ledgerId, userId]
    );
    if (!holding || !entry) return null;
    const { rows: entries } = await client.query(
        'SELECT * FROM investment_transactions WHERE investment_id = $1 AND seq >= $2 ORDER BY seq',
        [entry.investment_id, entry.seq]
    );
    return { entry, holding, entries };
}

async function saveAverages(client, updates) {
    for (const u of updates) {
        await client.query('UPDATE investment_transactions SET avg_price_before = $1 WHERE id = $2', [u.avg_price_before, u.id]);
    }
}

// Whether one of the sales in `entries` has a transaction the user can delete.
async function hasSaleTransaction(client, userId, entries) {
    const saleIds = entries.filter(e => e.transaction_type === 'sell').map(e => e.id);
    const { rows } = await client.query(
        'SELECT 1 FROM transactions WHERE investment_transaction_id = ANY($1::uuid[]) AND user_id = $2 LIMIT 1',
        [saleIds, userId]
    );
    return rows.length > 0;
}

// Undoes a ledger row. Returns null when the caller may go on, or the message
// explaining why nothing may change (the caller must then ROLLBACK).
async function reverseLedgerEntry(client, userId, ledgerId) {
    const locked = await lockLedgerEntry(client, userId, ledgerId);
    if (!locked) return null;
    const { holding, entries } = locked;

    const result = replayLedger(Number(holding.units), Number(holding.purchase_price_per_unit), entries, { remove: true });
    if (!result.ok) {
        if (await hasSaleTransaction(client, userId, entries))
            return 'Some of these units have been sold since this purchase. Delete the sale first, then delete this.';
        // Sold out with no sale to delete: the holding is hidden, so there is
        // nothing the user could do. Let the transaction go and leave the
        // holding and its ledger as they are.
        if (Number(holding.units) === 0) return null;
        return 'Some of these units have been sold or removed since this purchase, and there is no sale transaction to delete. Delete the holding on the Investments page first, then delete this.';
    }

    await client.query(
        'UPDATE investments SET units = $1, purchase_price_per_unit = $2, updated_at = NOW() WHERE id = $3',
        [result.units, result.avg, holding.id]
    );
    await saveAverages(client, result.updates);
    await client.query('DELETE FROM investment_transactions WHERE id = $1', [ledgerId]);
    return null;
}

// Carries a linked transaction's new amount and/or date onto its ledger row.
// The units stay fixed, so a new amount means a new price per unit. Returns a
// message when that price would not fit (the caller must then ROLLBACK).
async function updateLedgerEntry(client, userId, ledgerId, { amount, date }) {
    const locked = await lockLedgerEntry(client, userId, ledgerId);
    if (!locked) return null;
    const { entry, holding, entries } = locked;
    if (amount !== undefined && !(round4(amount / Number(entry.units)) < 1e11)) return TOO_LARGE;

    if (date !== undefined && entry.transaction_type === 'sell') {
        const { rows: [{ first }] } = await client.query('SELECT purchase_date::text AS first FROM investments WHERE id = $1', [holding.id]);
        if (first && String(date).slice(0, 10) < first)
            return `You can't sell before you bought it. This holding's purchase date is ${first}, so pick that day or later.`;
    }
    if (date !== undefined) {
        await client.query('UPDATE investment_transactions SET transaction_date = $1 WHERE id = $2', [date, ledgerId]);
    }
    if (amount === undefined) return null;

    const price = round4(amount / Number(entry.units));
    await client.query('UPDATE investment_transactions SET price_per_unit = $1 WHERE id = $2', [price, ledgerId]);
    if (entry.transaction_type !== 'buy') return null; // a sale price never moves the average

    const result = replayLedger(Number(holding.units), Number(holding.purchase_price_per_unit), entries, { price });
    await client.query('UPDATE investments SET purchase_price_per_unit = $1, updated_at = NOW() WHERE id = $2', [result.avg, holding.id]);
    await saveAverages(client, result.updates);
    return null;
}

module.exports = {
    round2, round4, roundUnits, replayLedger, buyIntoHolding, costPriceOf, holdingTooLarge, amountTooLarge, TOO_LARGE, insertLedgerEntry, ensureInvestmentCategory,
    insertLinkedTransaction, reverseLedgerEntry, updateLedgerEntry,
};
