const express = require('express');
const pool = require('../db/pool');
const auth = require('../middleware/auth');
const { notifyOnce } = require('../utils/fcm');
const { isPositiveNumber, isNonNegativeNumber, isValidDateString, isValidTransactionType, isValidInvestmentType } = require('../utils/validation');
const { weightedAverageBuy } = require('../utils/investmentMath');
const { roundUnits, insertLedgerEntry, reverseLedgerEntry, updateLedgerEntry } = require('../utils/investmentLedger');
const { applyGoalContribution, fireGoalMilestoneChecks } = require('../utils/goals');
const { nonSpendingExclusionSQL } = require('../utils/savingsRate');
const { suggest, learnInBackground, unlearnInBackground, relearnInBackground } = require('../utils/txClassifierStore');
const { collectEntrySignals } = require('../utils/txEntrySignals');
const { checkLargeCharge } = require('../utils/largeChargeAlert');
const { isOffBankSpend } = require('../utils/offBankSpend');
const router = express.Router();

router.use(auth);

router.get('/earliest', async (req, res) => {
    try {
        const result = await pool.query(
            'SELECT date FROM transactions WHERE user_id = $1 ORDER BY date ASC LIMIT 1',
            [req.user.id]
        );
        res.json({ date: result.rows[0]?.date || new Date().toISOString() });
    } catch (err) {
        console.error('[Transactions]', err.message);
        res.status(500).json({ error: 'Server error.' });
    }
});

router.get('/search', async (req, res) => {
    try {
        const { q, limit } = req.query;
        if (!q || q.trim().length < 2) return res.json({ transactions: [] });

        const parsedLimit = parseInt(limit, 10);
        const effectiveLimit = Number.isFinite(parsedLimit) && parsedLimit > 0
            ? Math.min(parsedLimit, 100)
            : 20;

        const result = await pool.query(
            `SELECT t.*, c.name AS category_name, c.icon AS category_icon, c.color AS category_color
       FROM transactions t
       LEFT JOIN categories c ON t.category_id = c.id
       WHERE t.user_id = $1
         AND (LOWER(t.description) LIKE LOWER($2) OR LOWER(c.name) LIKE LOWER($2) OR LOWER(t.notes) LIKE LOWER($2))
       ORDER BY t.date DESC LIMIT $3`,
            [req.user.id, `%${q.trim()}%`, effectiveLimit]
        );
        res.json({ transactions: result.rows });
    } catch (err) {
        console.error('[Transactions] search failed:', err.message);
        res.status(500).json({ error: 'Server error.' });
    }
});

router.get('/suggest', async (req, res) => {
    try {
        const description = typeof req.query.description === 'string' ? req.query.description.trim() : '';
        if (description.length < 2)
            return res.json({ ready: false, trained: 0, category: [], payment_method: [] });
        const parsedHour = parseInt(req.query.hour, 10);
        const input = {
            description,
            amount: typeof req.query.amount === 'string' ? req.query.amount : undefined,
            date: typeof req.query.date === 'string' ? req.query.date : undefined,
            type: req.query.type === 'income' ? 'income' : 'expense',
            hour: Number.isInteger(parsedHour) && parsedHour >= 0 && parsedHour <= 23 ? parsedHour : undefined,
        };
        res.json(await suggest(pool, req.user.id, input));
    } catch (err) {
        console.error('[Transactions] suggest failed:', err.message);
        res.status(500).json({ error: 'Server error.' });
    }
});

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const asUuid = v => (typeof v === 'string' && UUID_RE.test(v) ? v : null);
const asInt = v => { const n = parseInt(v, 10); return Number.isInteger(n) && n > 0 ? n : null; };

router.get('/context', async (req, res) => {
    try {
        const q = req.query;
        const amount = parseFloat(q.amount);
        if (!Number.isFinite(amount) || amount <= 0) return res.json({ signals: [] });
        const parsedHour = parseInt(q.hour, 10);
        const input = {
            type: q.type === 'income' ? 'income' : 'expense',
            amount,
            description: typeof q.description === 'string' ? q.description.slice(0, 255) : '',
            date: isValidDateString(q.date) ? q.date.slice(0, 10) : new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }),
            category_id: asUuid(q.category_id),
            payment_method: typeof q.payment_method === 'string' && q.payment_method ? q.payment_method : null,
            credit_card_id: asInt(q.credit_card_id),
            account_id: asInt(q.account_id),
            goal_id: asUuid(q.goal_id),
            exclude_id: asUuid(q.exclude_id),
            hour: Number.isInteger(parsedHour) && parsedHour >= 0 && parsedHour <= 23 ? parsedHour : null,
        };
        const signals = await collectEntrySignals(pool, req.user.id, input);
        res.json({ signals });
    } catch (err) {
        console.error('[Transactions] context failed:', err.message);
        res.status(500).json({ error: 'Server error.' });
    }
});

router.get('/', async (req, res) => {
    try {
        const { type, month, year, category_id, credit_card_id, limit, offset, from, to } = req.query;

        // from/to take outright precedence over month/year -- if either is present,
        // month/year are skipped entirely (not ANDed, not validated). This lets a
        // caller pass a half-open range (e.g. the still-open current billing cycle,
        // `from` with no `to`) without it accidentally being ANDed against an
        // unrelated month/year filter passed out of habit.
        if (from !== undefined && !isValidDateString(from))
            return res.status(400).json({ error: 'from must be a valid date (YYYY-MM-DD).' });
        if (to !== undefined && !isValidDateString(to))
            return res.status(400).json({ error: 'to must be a valid date (YYYY-MM-DD).' });
        const useDateRange = from !== undefined || to !== undefined;

        let query = `SELECT t.*, c.name AS category_name, c.icon AS category_icon, c.color AS category_color,
                         c.is_investment_category, g.name AS group_name
                  FROM transactions t
                  LEFT JOIN categories c ON t.category_id = c.id
                  LEFT JOIN expense_groups g ON g.id = t.group_id
                  WHERE t.user_id = $1`;
        const params = [req.user.id];
        let n = 1;

        if (type) { n++; query += ` AND t.type = $${n}`; params.push(type); }
        if (useDateRange) {
            if (from) { n++; query += ` AND t.date >= $${n}`; params.push(from); }
            if (to) { n++; query += ` AND t.date <= $${n}`; params.push(to); }
        } else {
            if (month) { n++; query += ` AND EXTRACT(MONTH FROM t.date) = $${n}`; params.push(month); }
            if (year) { n++; query += ` AND EXTRACT(YEAR  FROM t.date) = $${n}`; params.push(year); }
        }
        if (category_id) { n++; query += ` AND t.category_id = $${n}`; params.push(category_id); }
        if (credit_card_id) { n++; query += ` AND t.credit_card_id = $${n}`; params.push(credit_card_id); }

        query += ' ORDER BY t.date DESC, t.created_at DESC';

        const parsedLimit = parseInt(limit, 10);
        if (Number.isFinite(parsedLimit) && parsedLimit > 0) {
            n++; query += ` LIMIT $${n}`; params.push(Math.min(parsedLimit, 500));

            const parsedOffset = parseInt(offset, 10);
            if (Number.isFinite(parsedOffset) && parsedOffset > 0) {
                n++; query += ` OFFSET $${n}`; params.push(parsedOffset);
            }
        }

        const result = await pool.query(query, params);
        res.json({ transactions: result.rows });
    } catch (err) {
        console.error('[Transactions]', err.message);
        res.status(500).json({ error: 'Server error.' });
    }
});

router.post('/', async (req, res) => {
    try {
        const { type, amount, description, notes, tags, date, category_id, account_id, credit_card_id, payment_method, goal_id, source } = req.body;
        // Holding details describe a purchase, so money coming in can't carry them.
        const investment_details = type === 'expense' ? req.body.investment_details : undefined;
        if (!type || !amount || !description || !date)
            return res.status(400).json({ error: 'Type, amount, description and date are required.' });
        if (!isValidTransactionType(type))
            return res.status(400).json({ error: "Type must be 'income' or 'expense'." });
        if (!isPositiveNumber(amount))
            return res.status(400).json({ error: 'Amount must be a positive number.' });
        if (!isValidDateString(date))
            return res.status(400).json({ error: 'Date must be a valid date (YYYY-MM-DD).' });
        let isInvestmentCategory = false; // set by the category check below; feeds the large-charge skip rules
        if (credit_card_id) {
            // credit_card_id is only meaningful for user-entered spend -- the
            // income-side leg of a bill payment is written directly by
            // POST /api/credit-cards/:id/pay, never through this generic route.
            if (type !== 'expense')
                return res.status(400).json({ error: 'credit_card_id can only be set on an expense transaction.' });
            const { rows: cardCheck } = await pool.query(
                `SELECT id FROM credit_cards WHERE id = $1 AND user_id = $2`,
                [credit_card_id, req.user.id]
            );
            if (!cardCheck.length)
                return res.status(400).json({ error: 'Invalid credit_card_id.' });
        }
        if (category_id) {
            // Unlike credit_card_id/account_id below (and goal_id further down), this
            // check allows user_id IS NULL through: categories.user_id is nullable for
            // legacy pre-per-user default categories (see migration 001) that are
            // shared, not owned by anyone. bank_accounts/credit_cards/savings_goals
            // are all NOT NULL and must stay strict -- don't copy this OR-NULL
            // pattern onto them.
            const { rows: categoryCheck } = await pool.query(
                `SELECT id, is_investment_category FROM categories WHERE id = $1 AND (user_id = $2 OR user_id IS NULL)`,
                [category_id, req.user.id]
            );
            if (!categoryCheck.length)
                return res.status(400).json({ error: 'Invalid category_id.' });
            isInvestmentCategory = categoryCheck[0].is_investment_category === true;
        }
        if (account_id) {
            const { rows: accountCheck } = await pool.query(
                `SELECT id FROM bank_accounts WHERE id = $1 AND user_id = $2`,
                [account_id, req.user.id]
            );
            if (!accountCheck.length)
                return res.status(400).json({ error: 'Invalid account_id.' });
        }
        if (goal_id) {
            // Same ownership check PUT runs. The goal_id FK only proves the goal
            // exists, not that it's this user's, so check before the INSERT
            // below stores it. applyGoalContribution's own user_id filter stays
            // as a second guard (e.g. goal deleted between here and there).
            const { rows: goalCheck } = await pool.query(
                'SELECT id FROM savings_goals WHERE id = $1 AND user_id = $2',
                [goal_id, req.user.id]
            );
            if (!goalCheck.length)
                return res.status(400).json({ error: 'Invalid goal_id.' });
        }

        // Only 'manual' and 'sms' may be claimed by this public endpoint —
        // 'pdf_import' is stamped server-side by its own import route, never
        // by client-supplied input here ('cams_import' is a retired value).
        const txSource = source === 'sms' ? 'sms' : 'manual';

        // No account chosen: fall back to the default bank, unless this was paid
        // in a way that doesn't touch one. Callers that send no payment method
        // still get the default.
        const useDefaultBank = !account_id
            && !isOffBankSpend({ type, payment_method, credit_card_id, source: txSource });

        let tx;
        let investmentResult = null;
        let goalResult = null;

        if (!investment_details && !goal_id) {
            const result = await pool.query(
                `INSERT INTO transactions (user_id, category_id, type, amount, description, notes, tags, date, account_id, credit_card_id, payment_method, source)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *`,
                [req.user.id, category_id || null, type, amount, description, notes || null, tags || [], date, account_id || null, credit_card_id || null, payment_method || 'Cash', txSource]
            );
            tx = result.rows[0];

            if (useDefaultBank) {
                const { rows: defaults } = await pool.query(
                    `SELECT id FROM bank_accounts WHERE user_id = $1 AND is_default = TRUE LIMIT 1`,
                    [req.user.id]
                );
                if (defaults.length) {
                    await pool.query(
                        `UPDATE transactions SET account_id = $1 WHERE id = $2`,
                        [defaults[0].id, tx.id]
                    );
                    tx.account_id = defaults[0].id;
                }
            }
        } else {
            // Investments category with fund/asset details, and/or a linked savings
            // goal — create the transaction and apply whichever of those atomically
            // alongside it.
            let invType, name, ticker_or_folio, units, price_per_unit, scheme_code, account_label, invNotes;
            if (investment_details) {
                ({ type: invType, name, ticker_or_folio, units, price_per_unit, scheme_code, account_label, notes: invNotes } = investment_details);

                if (!isValidInvestmentType(invType))
                    return res.status(400).json({ error: 'Invalid investment type.' });
                if (!isPositiveNumber(units) || !(roundUnits(units) > 0))
                    return res.status(400).json({ error: 'Investment units must be greater than 0.' });
                if (!isNonNegativeNumber(price_per_unit))
                    return res.status(400).json({ error: 'Investment price_per_unit must be 0 or greater.' });
                if (!name || !name.trim())
                    return res.status(400).json({ error: 'Investment name is required.' });
            }

            const client = await pool.connect();
            try {
                await client.query('BEGIN');

                // goal_id must be stored on the row: DELETE and PUT reverse/move
                // the contribution only when the row carries it, and the
                // savings-rate exclusion keys off it.
                const txResult = await client.query(
                    `INSERT INTO transactions (user_id, category_id, type, amount, description, notes, tags, date, account_id, credit_card_id, payment_method, source, goal_id)
                     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING *`,
                    [req.user.id, category_id || null, type, amount, description, notes || null, tags || [], date, account_id || null, credit_card_id || null, payment_method || 'Cash', txSource, goal_id || null]
                );
                tx = txResult.rows[0];

                if (useDefaultBank) {
                    const { rows: defaults } = await client.query(
                        `SELECT id FROM bank_accounts WHERE user_id = $1 AND is_default = TRUE LIMIT 1`,
                        [req.user.id]
                    );
                    if (defaults.length) {
                        await client.query(`UPDATE transactions SET account_id = $1 WHERE id = $2`, [defaults[0].id, tx.id]);
                        tx.account_id = defaults[0].id;
                    }
                }

                if (investment_details) {
                    let investment, isNewHolding;
                    // The holding's average before this buy, kept on the ledger
                    // row so the buy can be taken out again.
                    let avgBefore = price_per_unit;

                    if (invType === 'mutual_fund' && scheme_code) {
                        // Race-free path: a unique index on (user_id, scheme_code) lets Postgres
                        // resolve concurrent/double-submitted buys of the same fund atomically —
                        // no separate SELECT-then-branch window for two requests to both "see" no
                        // existing holding and both INSERT a duplicate.
                        // The lock and read are only for avgBefore.
                        await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`${req.user.id}:scheme:${scheme_code}`]);
                        const { rows: held } = await client.query(
                            `SELECT * FROM investments WHERE user_id = $1 AND scheme_code = $2 FOR UPDATE`,
                            [req.user.id, scheme_code]
                        );
                        if (held.length) avgBefore = held[0].purchase_price_per_unit;
                        const upsertResult = await client.query(
                            `INSERT INTO investments
                                (user_id, type, name, ticker_or_folio, units, purchase_price_per_unit, current_nav_or_price,
                                 purchase_date, account_label, notes, scheme_code, last_price_updated_at, price_source)
                             VALUES ($1,'mutual_fund',$2,$3,$4,$5,$5,$6,$7,$8,$9,NOW(),'mfapi')
                             ON CONFLICT (user_id, scheme_code) WHERE scheme_code IS NOT NULL
                             DO UPDATE SET
                                units = investments.units + EXCLUDED.units,
                                purchase_price_per_unit = (investments.units * investments.purchase_price_per_unit
                                    + EXCLUDED.units * EXCLUDED.purchase_price_per_unit) / (investments.units + EXCLUDED.units),
                                current_nav_or_price = EXCLUDED.current_nav_or_price,
                                last_price_updated_at = NOW(),
                                price_source = 'mfapi',
                                updated_at = NOW()
                             RETURNING *, (created_at = updated_at) AS is_new_holding`,
                            [req.user.id, name.trim(), ticker_or_folio || null, units, price_per_unit,
                             date, account_label || null, invNotes || null, scheme_code]
                        );
                        investment = upsertResult.rows[0];
                        isNewHolding = investment.is_new_holding;
                    } else {
                        // No scheme_code (non-MF types, or MF entered without autocomplete): no unique
                        // constraint backs the match (free-text ticker/name could legitimately collide
                        // with pre-existing rows from manual entry or CAMS import), so serialize
                        // concurrent buys of the same identifier with a transaction-scoped advisory
                        // lock instead of a schema constraint.
                        const lockKey = `${req.user.id}:${invType}:${(ticker_or_folio || name.trim()).toLowerCase()}`;
                        await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [lockKey]);

                        let existing;
                        if (ticker_or_folio) {
                            existing = await client.query(
                                `SELECT * FROM investments WHERE user_id = $1 AND type = $2 AND ticker_or_folio = $3 ORDER BY units DESC FOR UPDATE`,
                                [req.user.id, invType, ticker_or_folio]
                            );
                        } else {
                            existing = await client.query(
                                `SELECT * FROM investments WHERE user_id = $1 AND type = $2 AND LOWER(name) = LOWER($3) ORDER BY units DESC FOR UPDATE`,
                                [req.user.id, invType, name.trim()]
                            );
                        }

                        if (existing.rows.length > 0) {
                            const row = existing.rows[0]; // may hold 0 units (sold out)
                            avgBefore = row.purchase_price_per_unit;
                            const { newUnits, newPrice } = weightedAverageBuy(
                                parseFloat(row.units), parseFloat(row.purchase_price_per_unit),
                                parseFloat(units), parseFloat(price_per_unit)
                            );
                            const updateResult = await client.query(
                                `UPDATE investments SET
                                    units = $1, purchase_price_per_unit = $2, current_nav_or_price = $3,
                                    updated_at = NOW()
                                 WHERE id = $4 RETURNING *`,
                                [newUnits, newPrice, price_per_unit, row.id]
                            );
                            investment = updateResult.rows[0];
                            isNewHolding = false;
                        } else {
                            const insertResult = await client.query(
                                `INSERT INTO investments
                                    (user_id, type, name, ticker_or_folio, units, purchase_price_per_unit, current_nav_or_price,
                                     purchase_date, account_label, notes, price_source)
                                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'manual') RETURNING *`,
                                [req.user.id, invType, name.trim(), ticker_or_folio || null, units, price_per_unit, price_per_unit,
                                 date, account_label || null, invNotes || null]
                            );
                            investment = insertResult.rows[0];
                            isNewHolding = true;
                        }
                    }

                    // Every buy made via this flow gets a ledger entry, linked to
                    // the transaction that paid for it.
                    const ledgerId = await insertLedgerEntry(client, {
                        investmentId: investment.id, userId: req.user.id, type: 'buy', units: roundUnits(units),
                        price: price_per_unit, date, notes: invNotes, avgBefore,
                    });
                    await client.query('UPDATE transactions SET investment_transaction_id = $1 WHERE id = $2', [ledgerId, tx.id]);
                    tx.investment_transaction_id = ledgerId;

                    investmentResult = {
                        id: investment.id,
                        is_new_holding: isNewHolding,
                        units: parseFloat(investment.units),
                        purchase_price_per_unit: parseFloat(investment.purchase_price_per_unit),
                        current_nav_or_price: parseFloat(investment.current_nav_or_price),
                    };
                }

                let updatedGoal = null;
                if (goal_id) {
                    updatedGoal = await applyGoalContribution(client, req.user.id, goal_id, parseFloat(amount));
                    if (!updatedGoal) {
                        await client.query('ROLLBACK');
                        return res.status(400).json({ error: 'Invalid goal_id.' });
                    }
                }

                await client.query('COMMIT');
                if (updatedGoal) {
                    goalResult = updatedGoal;
                    fireGoalMilestoneChecks(req.user.id, updatedGoal, parseFloat(amount));
                }
            } catch (err) {
                await client.query('ROLLBACK');
                throw err;
            } finally {
                client.release();
            }
        }

        res.status(201).json({
            transaction: tx,
            ...(investmentResult ? { investment: investmentResult } : {}),
            ...(goalResult ? { goal: goalResult } : {}),
        });

        learnInBackground(pool, req.user.id, tx);

        // Fire-and-forget: check if transaction count today is unusually high
        setImmediate(async () => {
            try {
                const today = tx.date;
                const alertKey = `high_tx_count:${req.user.id}:${today}`;

                const { rows } = await pool.query(
                    `SELECT COUNT(*) AS cnt FROM transactions WHERE user_id=$1 AND date=$2`,
                    [req.user.id, today]
                );
                const count = parseInt(rows[0]?.cnt || 0);
                if (count < 10) return;

                await notifyOnce(req.user.id, alertKey, {
                    title: 'High Spending Activity',
                    body: `You've logged ${count} transactions today. Everything going as planned?`,
                    data: { type: 'high_tx_count' },
                });
            } catch { /* silent */ }
        });

        // Fire-and-forget: check if any budget is now over 80%
        setImmediate(async () => {
            try {
                const month = tx.date.slice(0, 7); // 'YYYY-MM'
                const { rows: budgets } = await pool.query(
                    `SELECT b.id, b.category_id, b.amount,
                            COALESCE(SUM(t.amount),0) AS spent
                     FROM budgets b
                     LEFT JOIN transactions t
                       ON t.user_id = b.user_id
                      AND t.category_id = b.category_id
                      AND t.type = 'expense'
                      AND to_char(t.date, 'YYYY-MM') = $2
                     WHERE b.user_id = $1
                     GROUP BY b.id, b.category_id, b.amount
                     HAVING COALESCE(SUM(t.amount),0) / b.amount >= 0.8`,
                    [req.user.id, month]
                );

                for (const b of budgets) {
                    const pct = Math.round((b.spent / b.amount) * 100);
                    const alertKey = `budget_breach:${b.id}:${month}:${pct >= 100 ? '100' : '80'}`;

                    const { rows: cats } = await pool.query(
                        'SELECT name FROM categories WHERE id=$1', [b.category_id]
                    );
                    const catName = cats[0]?.name || 'A category';
                    await notifyOnce(req.user.id, alertKey, {
                        title: pct >= 100 ? 'Budget Exceeded' : 'Budget Alert',
                        body: `${catName}: ${pct}% of your budget used this month.`,
                        data: { type: 'budget_alert', category_id: String(b.category_id) },
                    });
                }
            } catch { /* silent — never delay response */ }
        });

        // Large-charge alert: pushes only when this expense is unusual for its
        // description/category history (same rule as the add-form warning),
        // or, with too little history to judge, when it's ≥ ₹25,000. Income,
        // transfers, goal/investment contributions and loan legs are skipped
        // before any history query runs. See utils/largeChargeAlert.js.
        // Recurring and card-EMI postings are inserted by their own crons,
        // never through this route, so they never reach this check.
        setImmediate(async () => {
            try {
                const alert = await checkLargeCharge(pool, req.user.id, {
                    ...tx, // goal_id comes from the INSERT's RETURNING *
                    // The investment flag isn't a transactions column; it comes
                    // from the category check above.
                    is_investment_category: isInvestmentCategory || !!investment_details,
                });
                if (!alert) return;
                await notifyOnce(req.user.id, alert.alertKey, {
                    title: alert.title,
                    body: alert.body,
                    data: alert.data,
                });
            } catch { /* silent — never delay response */ }
        });

        // Category spending spike vs same period last month (≥50% increase)
        setImmediate(async () => {
            try {
                if (!tx.category_id || tx.type !== 'expense') return;
                const monthStart = tx.date.slice(0, 8) + '01';
                const lastMonthDate = new Date(tx.date);
                lastMonthDate.setMonth(lastMonthDate.getMonth() - 1);
                const lastMonthStart = `${lastMonthDate.getFullYear()}-${String(lastMonthDate.getMonth() + 1).padStart(2, '0')}-01`;
                const lastMonthSameDay = lastMonthDate.toISOString().split('T')[0];

                const [{ rows: [thisRow] }, { rows: [lastRow] }] = await Promise.all([
                    pool.query(
                        `SELECT COALESCE(SUM(amount),0) AS total FROM transactions
                         WHERE user_id=$1 AND category_id=$2 AND type='expense' AND date BETWEEN $3 AND $4
                         AND ${nonSpendingExclusionSQL('transactions')}`,
                        [req.user.id, tx.category_id, monthStart, tx.date]
                    ),
                    pool.query(
                        `SELECT COALESCE(SUM(amount),0) AS total FROM transactions
                         WHERE user_id=$1 AND category_id=$2 AND type='expense' AND date BETWEEN $3 AND $4
                         AND ${nonSpendingExclusionSQL('transactions')}`,
                        [req.user.id, tx.category_id, lastMonthStart, lastMonthSameDay]
                    ),
                ]);
                const thisTotal = parseFloat(thisRow.total);
                const lastTotal = parseFloat(lastRow.total);
                if (lastTotal < 500 || thisTotal < lastTotal * 1.5) return;

                const pct = Math.round(((thisTotal - lastTotal) / lastTotal) * 100);
                const alertKey = `cat_spike:${tx.category_id}:${tx.date.slice(0, 7)}`;

                const { rows: cats } = await pool.query('SELECT name FROM categories WHERE id=$1', [tx.category_id]);
                await notifyOnce(req.user.id, alertKey, {
                    title: 'Spending Spike Spotted 📊',
                    body: `Your ${cats[0]?.name || 'category'} spending is ${pct}% higher than last month at this point. Just keeping you in the loop! 😊`,
                    data: { type: 'category_spike', category_id: String(tx.category_id) },
                });
            } catch { }
        });

        // Spending streak (notify at 3, 7, 14, 30 days)
        setImmediate(async () => {
            try {
                const { rows: datRows } = await pool.query(
                    `SELECT DISTINCT date::text FROM transactions
                     WHERE user_id=$1 AND date >= CURRENT_DATE - INTERVAL '31 days'
                     ORDER BY date DESC`,
                    [req.user.id]
                );
                let streak = 0;
                for (let i = 0; i < datRows.length; i++) {
                    const expected = new Date(tx.date);
                    expected.setDate(new Date(tx.date).getDate() - i);
                    if (datRows[i].date === expected.toISOString().split('T')[0]) streak++;
                    else break;
                }
                if (![3, 7, 14, 30].includes(streak)) return;

                const alertKey = `streak:${streak}:${tx.date.slice(0, 7)}`;
                await notifyOnce(req.user.id, alertKey, {
                    title: `${streak}-Day Tracking Streak! 🔥`,
                    body: streak === 30
                        ? `30 days straight of logging your finances — you're an absolute rockstar! 🌟`
                        : `${streak} days in a row of tracking your spending — you're absolutely crushing it! Keep going! 💪`,
                    data: { type: 'streak', days: String(streak) },
                });
            } catch { }
        });
    } catch (err) {
        console.error('[Transactions]', err.message);
        res.status(500).json({ error: 'Server error.' });
    }
});

// A transaction linked to a buy or sell (investment_transaction_id) keeps that
// ledger row in step: a new amount changes its price per unit (units are fixed)
// and, for a buy, the holding's average; a new date moves it. Changing its type
// or taking it out of the investment category is refused with 409.
// Transactions with no link (anything from before linking) never touch holdings.
// Goal saved_amount is kept accurate too -- see the reconciliation block below.
router.put('/:id', async (req, res) => {
    try {
        const { type, amount, description, notes, tags, date, category_id, credit_card_id, payment_method } = req.body;
        if (type !== undefined && !isValidTransactionType(type))
            return res.status(400).json({ error: "Type must be 'income' or 'expense'." });
        if (amount !== undefined && !isPositiveNumber(amount))
            return res.status(400).json({ error: 'Amount must be a positive number.' });
        if (date !== undefined && !isValidDateString(date))
            return res.status(400).json({ error: 'Date must be a valid date (YYYY-MM-DD).' });
        if (credit_card_id) {
            if (type !== undefined && type !== 'expense')
                return res.status(400).json({ error: 'credit_card_id can only be set on an expense transaction.' });
            const { rows: cardCheck } = await pool.query(
                `SELECT id FROM credit_cards WHERE id = $1 AND user_id = $2`,
                [credit_card_id, req.user.id]
            );
            if (!cardCheck.length)
                return res.status(400).json({ error: 'Invalid credit_card_id.' });
        }
        if (category_id) {
            const { rows: categoryCheck } = await pool.query(
                `SELECT id FROM categories WHERE id = $1 AND (user_id = $2 OR user_id IS NULL)`,
                [category_id, req.user.id]
            );
            if (!categoryCheck.length)
                return res.status(400).json({ error: 'Invalid category_id.' });
        }

        const existing = await pool.query(
            'SELECT * FROM transactions WHERE id = $1 AND user_id = $2',
            [req.params.id, req.user.id]
        );
        if (existing.rows.length === 0)
            return res.status(404).json({ error: 'Transaction not found.' });
        let before = existing.rows[0];

        // credit_card_id: explicitly clear it (not just leave stale) whenever the
        // client sends payment_method other than 'Credit Card', or sends
        // credit_card_id: null outright -- same "explicit null" reasoning as notes
        // above, since a bare COALESCE would never let a real value go back to null.
        const clearCreditCardId = ('payment_method' in req.body && payment_method !== 'Credit Card')
            || ('credit_card_id' in req.body && req.body.credit_card_id === null);

        // goal_id: same "explicit null to clear" pattern. If the goal is changing
        // (including to/from unlinked) or the amount is changing on a linked goal,
        // the contribution needs to be reconciled on the goal(s) involved.
        const goalIdProvided = 'goal_id' in req.body;
        const clearGoalId = goalIdProvided && req.body.goal_id === null;
        let newGoalId = goalIdProvided ? (req.body.goal_id || null) : before.goal_id;
        const newAmount = amount !== undefined ? parseFloat(amount) : parseFloat(before.amount);

        // account_id: same "explicit null to clear" pattern. The form sends it on
        // every save -- the bank account for UPI/debit/net banking, null for cash
        // and card spending (which must not move a bank balance). Omitted = keep.
        const accountProvided = 'account_id' in req.body;
        const newAccountId = accountProvided ? (req.body.account_id || null) : null;
        if (newAccountId) {
            const { rows: acctCheck } = await pool.query(
                'SELECT id FROM bank_accounts WHERE id = $1 AND user_id = $2',
                [newAccountId, req.user.id]
            );
            if (!acctCheck.length)
                return res.status(400).json({ error: 'Invalid account_id.' });
        }

        if (newGoalId && newGoalId !== before.goal_id) {
            const { rows: goalCheck } = await pool.query(
                'SELECT id FROM savings_goals WHERE id = $1 AND user_id = $2',
                [newGoalId, req.user.id]
            );
            if (!goalCheck.length)
                return res.status(400).json({ error: 'Invalid goal_id.' });
        }

        const client = await pool.connect();
        try {
            await client.query('BEGIN');

            let categoryToWrite = category_id;
            if (before.investment_transaction_id) {
                // Re-read under a lock so two edits can't both reprice the buy.
                const { rows: locked } = await client.query(
                    'SELECT * FROM transactions WHERE id = $1 AND user_id = $2 FOR UPDATE',
                    [req.params.id, req.user.id]
                );
                if (!locked.length) {
                    await client.query('ROLLBACK');
                    return res.status(404).json({ error: 'Transaction not found.' });
                }
                before = locked[0];
                if (!goalIdProvided) newGoalId = before.goal_id;
            }
            if (before.investment_transaction_id) {
                // The UPDATE below writes category_id as given, so an omitted one
                // would drop the category.
                categoryToWrite = 'category_id' in req.body ? (category_id || null) : before.category_id;
                let leavesInvestments = false;
                if (before.category_id && categoryToWrite !== before.category_id) {
                    const { rows: cats } = await client.query(
                        'SELECT id, is_investment_category FROM categories WHERE id = ANY($1::uuid[])',
                        [[before.category_id, categoryToWrite].filter(Boolean)]
                    );
                    const isInvestment = id => cats.some(c => c.id === id && c.is_investment_category);
                    leavesInvestments = isInvestment(before.category_id) && !isInvestment(categoryToWrite);
                }
                if (leavesInvestments || (type !== undefined && type !== before.type)) {
                    await client.query('ROLLBACK');
                    return res.status(409).json({
                        error: 'This is linked to an investment, so its type and category can\'t change. Delete it and add it again.',
                        code: 'LINKED_INVESTMENT',
                    });
                }
            }

            const result = await client.query(
                `UPDATE transactions SET
             type = COALESCE($1,type), amount = COALESCE($2,amount),
             description = COALESCE($3,description),
             notes = CASE WHEN $4::text IS NOT NULL THEN $4 WHEN $11::boolean THEN NULL ELSE notes END,
             tags = COALESCE($5,tags), date = COALESCE($6,date),
             category_id = $7,
             credit_card_id = CASE WHEN $12::boolean THEN NULL ELSE COALESCE($13,credit_card_id) END,
             goal_id = CASE WHEN $14::boolean THEN NULL ELSE COALESCE($15::uuid,goal_id) END,
             account_id = CASE WHEN $16::boolean THEN $17::int ELSE account_id END,
             payment_method = COALESCE($8,payment_method), updated_at = NOW()
           WHERE id = $9 AND user_id = $10 RETURNING *`,
                [type, amount, description, notes, tags, date, categoryToWrite, payment_method,
                 req.params.id, req.user.id, 'notes' in req.body && req.body.notes === null,
                 clearCreditCardId, credit_card_id || null,
                 clearGoalId, goalIdProvided && req.body.goal_id ? req.body.goal_id : null,
                 accountProvided, newAccountId]
            );

            if (before.investment_transaction_id) {
                // The form resends the amount on every save; only a real change
                // may overwrite the price (the paid total can include fees).
                await updateLedgerEntry(client, req.user.id, before.investment_transaction_id, {
                    amount: newAmount !== parseFloat(before.amount) ? newAmount : undefined,
                    date,
                });
            }

            const goalChanged = before.goal_id !== newGoalId;
            const amountChangedOnSameGoal = !goalChanged && newGoalId && newAmount !== parseFloat(before.amount);
            let oldGoalResult = null, newGoalResult = null;
            if (goalChanged || amountChangedOnSameGoal) {
                if (before.goal_id) oldGoalResult = await applyGoalContribution(client, req.user.id, before.goal_id, -parseFloat(before.amount));
                if (newGoalId) newGoalResult = await applyGoalContribution(client, req.user.id, newGoalId, newAmount);
            }

            await client.query('COMMIT');
            res.json({ transaction: result.rows[0] });

            relearnInBackground(pool, req.user.id, before, result.rows[0]);

            if (oldGoalResult) fireGoalMilestoneChecks(req.user.id, oldGoalResult, -parseFloat(before.amount));
            if (newGoalResult) fireGoalMilestoneChecks(req.user.id, newGoalResult, newAmount);
        } catch (err) {
            await client.query('ROLLBACK');
            throw err;
        } finally {
            client.release();
        }
    } catch (err) {
        console.error('[Transactions]', err.message);
        res.status(500).json({ error: 'Server error.' });
    }
});


// Deleting a transaction linked to a buy or sell undoes that ledger row: a buy
// takes its units and cost back out, a sale puts its units back. If later sales
// depend on a buy's units, nothing is deleted (409), unless the holding is sold
// out with no sale transaction to delete, which deletes this row alone.
// Transactions with no link never touch holdings.
router.delete('/:id', async (req, res) => {
    try {
        const client = await pool.connect();
        try {
            await client.query('BEGIN');
            const result = await client.query(
                // created_at as text too: exact to the microsecond (a JS Date
                // would round it to milliseconds), for the linked-debit check below.
                'DELETE FROM transactions WHERE id = $1 AND user_id = $2 RETURNING *, created_at::text AS created_at_exact',
                [req.params.id, req.user.id]
            );
            if (result.rows.length === 0) {
                await client.query('ROLLBACK');
                return res.status(404).json({ error: 'Transaction not found.' });
            }
            // A credit card bill payment (or any future transfer_group_id-linked
            // pair) is two rows sharing one group id -- deleting one leg without
            // the other would leave an orphaned half-transaction, so delete any
            // sibling too.
            //
            // Except a bank debit that was LINKED to the payment (POST
            // /credit-cards/:id/pay with link_transaction_id): it existed before
            // the payment -- usually an imported bank-statement line -- so
            // deleting the payment's card side must keep it, just unlinked.
            // Rows written in one DB transaction share created_at (Postgres
            // CURRENT_TIMESTAMP is the transaction start), so a sibling with a
            // different created_at predates the payment.
            const deleted = result.rows[0];
            const removed = [deleted];
            if (deleted.transfer_group_id) {
                const isCardSideOfPayment = deleted.credit_card_id != null && (deleted.tags || []).includes('credit_card_payment');
                if (isCardSideOfPayment) {
                    await client.query(
                        `UPDATE transactions
                         SET tags = array_remove(tags, 'credit_card_payment'), transfer_group_id = NULL
                         WHERE transfer_group_id = $1 AND user_id = $2 AND created_at IS DISTINCT FROM $3::timestamp`,
                        [deleted.transfer_group_id, req.user.id, deleted.created_at_exact]
                    );
                }
                const siblings = await client.query(
                    'DELETE FROM transactions WHERE transfer_group_id = $1 AND user_id = $2 RETURNING investment_transaction_id',
                    [deleted.transfer_group_id, req.user.id]
                );
                removed.push(...(siblings?.rows || []));
            }
            for (const row of removed) {
                if (!row.investment_transaction_id) continue;
                const refusal = await reverseLedgerEntry(client, req.user.id, row.investment_transaction_id);
                if (refusal) {
                    await client.query('ROLLBACK');
                    return res.status(409).json({ error: refusal, code: 'SOLD_SINCE' });
                }
            }
            await client.query(
                'INSERT INTO transaction_deletions (user_id, source) VALUES ($1, $2)',
                [req.user.id, result.rows[0].source]
            );
            let deletedGoalResult = null;
            if (result.rows[0].goal_id) {
                deletedGoalResult = await applyGoalContribution(client, req.user.id, result.rows[0].goal_id, -parseFloat(result.rows[0].amount));
            }
            await client.query('COMMIT');
            res.json({ message: 'Deleted.' });
            unlearnInBackground(pool, req.user.id, result.rows[0]);
            if (deletedGoalResult) fireGoalMilestoneChecks(req.user.id, deletedGoalResult, -parseFloat(result.rows[0].amount));
        } catch (err) {
            await client.query('ROLLBACK');
            throw err;
        } finally {
            client.release();
        }
    } catch (err) {
        console.error('[Transactions]', err.message);
        res.status(500).json({ error: 'Server error.' });
    }
});

module.exports = router;