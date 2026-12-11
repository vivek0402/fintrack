const express = require('express');
const pool = require('../db/pool');
const auth = require('../middleware/auth');
const { isPositiveNumber, isNonNegativeNumber, isValidDateString, isValidInvestmentType } = require('../utils/validation');
const { round2, roundUnits, insertLedgerEntry, insertLinkedTransaction, buyIntoHolding, holdingTooLarge, amountTooLarge, TOO_LARGE } = require('../utils/investmentLedger');
const { istDateStr } = require('../utils/istDate');
const { learnInBackground } = require('../utils/txClassifierStore');
const router = express.Router();

router.use(auth);

// True when `id` is one of the user's bank accounts.
async function ownsBankAccount(userId, id) {
    if (!/^[1-9]\d{0,8}$/.test(String(id))) return false;
    const { rows } = await pool.query('SELECT id FROM bank_accounts WHERE id = $1 AND user_id = $2', [id, userId]);
    return rows.length > 0;
}

// What a holding is counted in, for messages (the app shows the same words).
const UNIT_NAMES = { gold: 'gram', stock: 'share', crypto: 'coin' };

function withComputedFields(row) {
    const units = parseFloat(row.units);
    const purchasePrice = parseFloat(row.purchase_price_per_unit);
    const currentPrice = parseFloat(row.current_nav_or_price);

    const current_value = round2(units * currentPrice);
    const total_invested = round2(units * purchasePrice);
    const unrealized_gain = round2(current_value - total_invested);
    const unrealized_gain_pct = total_invested > 0
        ? parseFloat(((unrealized_gain / total_invested) * 100).toFixed(2))
        : 0;

    return {
        ...row,
        current_value,
        total_invested,
        unrealized_gain,
        unrealized_gain_pct,
    };
}

router.get('/', async (req, res) => {
    try {
        const result = await pool.query(
            // A fully sold holding (0 units) keeps its history but isn't listed.
            'SELECT * FROM investments WHERE user_id = $1 AND units > 0',
            [req.user.id]
        );
        const investments = result.rows
            .map(withComputedFields)
            .sort((a, b) => b.current_value - a.current_value);
        res.json({ investments });
    } catch (err) {
        console.error('[Investments]', err.message);
        res.status(500).json({ error: 'Server error.' });
    }
});

router.get('/summary', async (req, res) => {
    try {
        const result = await pool.query(
            // A fully sold holding (0 units) keeps its history but isn't listed.
            'SELECT * FROM investments WHERE user_id = $1 AND units > 0',
            [req.user.id]
        );
        const investments = result.rows.map(withComputedFields);

        const total_invested = investments.reduce((s, r) => s + r.total_invested, 0);
        const total_current_value = investments.reduce((s, r) => s + r.current_value, 0);
        const total_unrealized_gain = total_current_value - total_invested;
        const total_unrealized_gain_pct = total_invested > 0
            ? parseFloat(((total_unrealized_gain / total_invested) * 100).toFixed(2))
            : 0;

        const byTypeMap = new Map();
        for (const inv of investments) {
            if (!byTypeMap.has(inv.type)) {
                byTypeMap.set(inv.type, { type: inv.type, count: 0, total_invested: 0, total_current_value: 0 });
            }
            const entry = byTypeMap.get(inv.type);
            entry.count += 1;
            entry.total_invested += inv.total_invested;
            entry.total_current_value += inv.current_value;
        }
        const by_type = Array.from(byTypeMap.values()).map(entry => ({
            ...entry,
            unrealized_gain_pct: entry.total_invested > 0
                ? parseFloat((((entry.total_current_value - entry.total_invested) / entry.total_invested) * 100).toFixed(2))
                : 0,
        }));

        const top_holdings = [...investments]
            .sort((a, b) => b.current_value - a.current_value)
            .slice(0, 5)
            .map(inv => ({
                id: inv.id,
                name: inv.name,
                type: inv.type,
                current_value: inv.current_value,
                unrealized_gain_pct: inv.unrealized_gain_pct,
            }));

        res.json({
            total_invested,
            total_current_value,
            total_unrealized_gain,
            total_unrealized_gain_pct,
            by_type,
            top_holdings,
        });
    } catch (err) {
        console.error('[Investments]', err.message);
        res.status(500).json({ error: 'Server error.' });
    }
});

// Adding a holding is a buy: one already held under this name or ticker (even
// sold down to 0 units) takes the units at a weighted average instead of a
// second row appearing. With a bank account the payment is recorded too.
router.post('/', async (req, res) => {
    try {
        const { type, name, ticker_or_folio, units, purchase_price_per_unit, current_nav_or_price, purchase_date, account_label, notes, paid_from_account_id } = req.body;

        if (!type || !name || units === undefined || purchase_price_per_unit === undefined || current_nav_or_price === undefined || !purchase_date)
            return res.status(400).json({ error: 'type, name, units, purchase_price_per_unit, current_nav_or_price and purchase_date are required.' });
        if (typeof name !== 'string' || !name.trim())
            return res.status(400).json({ error: 'name is required.' });
        if (!isValidInvestmentType(type))
            return res.status(400).json({ error: 'Invalid investment type.' });
        if (!isPositiveNumber(units) || !(roundUnits(units) > 0))
            return res.status(400).json({ error: 'units must be greater than 0.' });
        if (!isNonNegativeNumber(purchase_price_per_unit))
            return res.status(400).json({ error: 'purchase_price_per_unit must be 0 or greater.' });
        if (!isNonNegativeNumber(current_nav_or_price))
            return res.status(400).json({ error: 'current_nav_or_price must be 0 or greater.' });
        if (!isValidDateString(purchase_date))
            return res.status(400).json({ error: 'purchase_date must be a valid date (YYYY-MM-DD).' });
        if (purchase_date.slice(0, 10) > istDateStr())
            return res.status(400).json({ error: 'purchase_date cannot be in the future.' });
        if (holdingTooLarge(units, purchase_price_per_unit, current_nav_or_price))
            return res.status(400).json({ error: TOO_LARGE });

        const payFromBank = !(paid_from_account_id === undefined || paid_from_account_id === null || paid_from_account_id === '');
        const amount = round2(roundUnits(units) * parseFloat(purchase_price_per_unit));
        if (payFromBank) {
            if (!(amount > 0))
                return res.status(400).json({ error: 'To pay from a bank account, units times purchase price must be more than 0.' });
            if (!(await ownsBankAccount(req.user.id, paid_from_account_id)))
                return res.status(400).json({ error: 'Invalid paid_from_account_id.' });
        }

        const client = await pool.connect();
        let holding, isNewHolding, transaction = null;
        try {
            await client.query('BEGIN');
            let ledgerId;
            ({ investment: holding, isNewHolding, ledgerId } = await buyIntoHolding(client, {
                userId: req.user.id, type, name, ticker: ticker_or_folio, units,
                costPrice: parseFloat(purchase_price_per_unit), currentPrice: parseFloat(current_nav_or_price),
                date: purchase_date, accountLabel: account_label, notes,
            }));
            if (payFromBank) {
                transaction = await insertLinkedTransaction(client, {
                    userId: req.user.id, type: 'expense', amount, description: `Bought ${name.trim()}`,
                    date: purchase_date, accountId: Number(paid_from_account_id), ledgerId,
                });
            }
            await client.query('COMMIT');
        } catch (err) {
            await client.query('ROLLBACK');
            throw err;
        } finally {
            client.release();
        }
        res.status(201).json({ investment: withComputedFields(holding), is_new_holding: isNewHolding, ...(transaction ? { transaction } : {}) });
        if (transaction) learnInBackground(pool, req.user.id, transaction);
    } catch (err) {
        console.error('[Investments]', err.message);
        res.status(500).json({ error: 'Server error.' });
    }
});

router.patch('/:id', async (req, res) => {
    try {
        const existing = await pool.query(
            'SELECT id, user_id, units FROM investments WHERE id = $1',
            [req.params.id]
        );
        if (existing.rows.length === 0)
            return res.status(404).json({ error: 'Investment not found.' });
        if (existing.rows[0].user_id !== req.user.id)
            return res.status(403).json({ error: 'Forbidden.' });

        const { current_nav_or_price, units, name, account_label, notes, ticker_or_folio } = req.body;
        if (current_nav_or_price !== undefined && !isNonNegativeNumber(current_nav_or_price))
            return res.status(400).json({ error: 'current_nav_or_price must be 0 or greater.' });
        if (units !== undefined && (!isPositiveNumber(units) || !(roundUnits(units) > 0)))
            return res.status(400).json({ error: 'units must be greater than 0.' });
        if (name !== undefined && name !== null && (typeof name !== 'string' || !name.trim()))
            return res.status(400).json({ error: 'name can\'t be blank.' });
        if (ticker_or_folio !== undefined && ticker_or_folio !== null && typeof ticker_or_folio !== 'string')
            return res.status(400).json({ error: 'ticker_or_folio must be text.' });
        if (holdingTooLarge(units ?? existing.rows[0].units ?? 0, current_nav_or_price ?? 0))
            return res.status(400).json({ error: TOO_LARGE });

        const updateHolding = (db) => db.query(
            `UPDATE investments SET
               current_nav_or_price = COALESCE($1, current_nav_or_price),
               units = COALESCE($2, units),
               name = COALESCE($3, name),
               account_label = COALESCE($4, account_label),
               notes = COALESCE($5, notes),
               -- A blank ticker clears it. A changed one drops the old symbol's price stamp so the next refresh reprices it.
               ticker_or_folio = CASE WHEN $8::boolean THEN NULLIF(TRIM($9), '') ELSE ticker_or_folio END,
               last_price_updated_at = CASE WHEN $8::boolean AND NULLIF(TRIM($9), '') IS DISTINCT FROM ticker_or_folio THEN NULL ELSE last_price_updated_at END,
               updated_at = NOW()
             WHERE id = $6 AND user_id = $7 RETURNING *`,
            [current_nav_or_price, units, typeof name === 'string' ? name.trim() : name, account_label, notes, req.params.id, req.user.id,
             ticker_or_folio !== undefined, typeof ticker_or_folio === 'string' ? ticker_or_folio : null]
        );

        // Units set by hand are no longer what the buys and sales add up to, so
        // undoing one of those later would be wrong: its transactions become
        // plain rows. Transactions first, the lock order their DELETE/PUT use.
        const unitsChange = units !== undefined && units !== null
            && roundUnits(units) !== Number(existing.rows[0].units);
        let result;
        if (!unitsChange) {
            result = await updateHolding(pool);
        } else {
            const client = await pool.connect();
            try {
                await client.query('BEGIN');
                await client.query(
                    `UPDATE transactions SET investment_transaction_id = NULL
                     WHERE user_id = $1 AND investment_transaction_id IN
                       (SELECT id FROM investment_transactions WHERE investment_id = $2)`,
                    [req.user.id, req.params.id]
                );
                result = await updateHolding(client);
                await client.query('COMMIT');
            } catch (err) {
                await client.query('ROLLBACK');
                throw err;
            } finally {
                client.release();
            }
        }
        res.json({ investment: withComputedFields(result.rows[0]) });
    } catch (err) {
        console.error('[Investments]', err.message);
        res.status(500).json({ error: 'Server error.' });
    }
});

// Sells some or all of a holding. The average buy price stays as it is. With
// account_id the proceeds land in that bank account as a linked income row.
router.post('/:id/sell', async (req, res) => {
    try {
        const existing = await pool.query('SELECT id, user_id FROM investments WHERE id = $1', [req.params.id]);
        if (existing.rows.length === 0)
            return res.status(404).json({ error: 'Investment not found.' });
        if (existing.rows[0].user_id !== req.user.id)
            return res.status(403).json({ error: 'Forbidden.' });

        const { units, price_per_unit, date, account_id } = req.body;
        if (!isPositiveNumber(units) || !(roundUnits(units) > 0))
            return res.status(400).json({ error: 'units must be greater than 0.' });
        if (!isNonNegativeNumber(price_per_unit))
            return res.status(400).json({ error: 'price_per_unit must be 0 or greater.' });
        if (!isValidDateString(date))
            return res.status(400).json({ error: 'date must be a valid date (YYYY-MM-DD).' });
        if (date.slice(0, 10) > istDateStr())
            return res.status(400).json({ error: 'date cannot be in the future.' });
        const hasAccount = account_id !== undefined && account_id !== null && account_id !== '';
        if (hasAccount && !(await ownsBankAccount(req.user.id, account_id)))
            return res.status(400).json({ error: 'Invalid account_id.' });

        const soldUnits = roundUnits(units);
        const price = parseFloat(price_per_unit);
        const proceeds = round2(soldUnits * price);
        if (holdingTooLarge(units, price) || amountTooLarge(proceeds))
            return res.status(400).json({ error: TOO_LARGE });

        const client = await pool.connect();
        let holding, transaction = null;
        try {
            await client.query('BEGIN');
            // Row lock: two sales arriving together must not both pass the check.
            const { rows: [held] } = await client.query(
                'SELECT *, purchase_date::text AS purchase_date_text FROM investments WHERE id = $1 AND user_id = $2 FOR UPDATE',
                [req.params.id, req.user.id]
            );
            if (!held) {
                await client.query('ROLLBACK');
                return res.status(404).json({ error: 'Investment not found.' });
            }
            if (held.purchase_date_text && date.slice(0, 10) < held.purchase_date_text) {
                await client.query('ROLLBACK');
                return res.status(400).json({ error: `You can't sell before you bought it. This holding's purchase date is ${held.purchase_date_text}, so pick that day or later.` });
            }
            if (soldUnits > Number(held.units)) {
                await client.query('ROLLBACK');
                return res.status(400).json({ error: `You only hold ${Number(held.units)} ${UNIT_NAMES[held.type] || 'unit'}s.`, code: 'INSUFFICIENT_UNITS' });
            }
            holding = (await client.query(
                'UPDATE investments SET units = units - $1, updated_at = NOW() WHERE id = $2 RETURNING *',
                [soldUnits, held.id]
            )).rows[0];
            const ledgerId = await insertLedgerEntry(client, {
                investmentId: held.id, userId: req.user.id, type: 'sell', units: soldUnits,
                price, date, avgBefore: held.purchase_price_per_unit,
            });
            if (hasAccount && proceeds > 0) {
                transaction = await insertLinkedTransaction(client, {
                    userId: req.user.id, type: 'income', amount: proceeds, description: `Sold ${held.name}`,
                    date, accountId: Number(account_id), ledgerId,
                });
            }
            await client.query('COMMIT');
        } catch (err) {
            await client.query('ROLLBACK');
            throw err;
        } finally {
            client.release();
        }
        res.status(201).json({ investment: withComputedFields(holding), transaction });
        if (transaction) learnInBackground(pool, req.user.id, transaction);
    } catch (err) {
        console.error('[Investments]', err.message);
        res.status(500).json({ error: 'Server error.' });
    }
});

// Deleting a holding keeps its transactions: the money did move. Its ledger rows
// cascade away, which leaves those transactions unlinked (ON DELETE SET NULL).
router.delete('/:id', async (req, res) => {
    try {
        const existing = await pool.query(
            'SELECT id, user_id FROM investments WHERE id = $1',
            [req.params.id]
        );
        if (existing.rows.length === 0)
            return res.status(404).json({ error: 'Investment not found.' });
        if (existing.rows[0].user_id !== req.user.id)
            return res.status(403).json({ error: 'Forbidden.' });

        // One statement: the count is taken from the snapshot before the cascade
        // unlinks those transactions.
        const { rows: [kept] } = await pool.query(
            `WITH kept AS (
                SELECT COUNT(*)::int AS n FROM transactions
                WHERE user_id = $2 AND investment_transaction_id IN (SELECT id FROM investment_transactions WHERE investment_id = $1)
             ), gone AS (DELETE FROM investments WHERE id = $1 AND user_id = $2 RETURNING id)
             SELECT n FROM kept`,
            [req.params.id, req.user.id]
        );
        res.json({ message: 'Investment deleted', keptTransactions: kept ? kept.n : 0 });
    } catch (err) {
        console.error('[Investments]', err.message);
        res.status(500).json({ error: 'Server error.' });
    }
});

module.exports = router;
