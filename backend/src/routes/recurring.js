const express = require('express');
const pool = require('../db/pool');
const auth = require('../middleware/auth');
const { notifyOnce } = require('../utils/fcm');
const { isPositiveNumber, isValidTransactionType, isValidRecurringFrequency } = require('../utils/validation');
const { istDateStr } = require('../utils/istDate');
const { firstRecurringDueDate, monthlyAnchorDay, validDay } = require('../utils/recurringSchedule');
const { postDueRecurring } = require('../utils/recurringPosting');
const router = express.Router();

router.use(auth);

router.get('/', async (req, res) => {
    try {
        const result = await pool.query(
            `SELECT r.*, c.name AS category_name, c.color AS category_color, c.icon AS category_icon, c.is_investment_category
       FROM recurring_transactions r LEFT JOIN categories c ON r.category_id = c.id AND (c.user_id = r.user_id OR c.user_id IS NULL)
       WHERE r.user_id=$1 ORDER BY r.created_at DESC`,
            [req.user.id]
        );
        res.json({ recurring: result.rows });
    } catch (err) {
        console.error('[Recurring]', err.message);
        res.status(500).json({ error: 'Server error.' });
    }
});

router.post('/', async (req, res) => {
    try {
        const { type, amount, description, notes, category_id, frequency, day_of_month } = req.body;
        if (!type || !amount || !description || !frequency)
            return res.status(400).json({ error: 'Type, amount, description and frequency are required.' });
        if (!isValidTransactionType(type))
            return res.status(400).json({ error: "Type must be 'income' or 'expense'." });
        if (!isPositiveNumber(amount))
            return res.status(400).json({ error: 'Amount must be a positive number.' });
        if (!isValidRecurringFrequency(frequency))
            return res.status(400).json({ error: "Frequency must be 'daily', 'weekly', or 'monthly'." });
        if (day_of_month != null && day_of_month !== '' && !validDay(day_of_month))
            return res.status(400).json({ error: 'Day of month must be a whole number from 1 to 31.' });
        if (category_id) {
            const { rows: categoryCheck } = await pool.query(
                `SELECT id FROM categories WHERE id = $1 AND (user_id = $2 OR user_id IS NULL)`,
                [category_id, req.user.id]
            );
            if (!categoryCheck.length)
                return res.status(400).json({ error: 'Invalid category_id.' });
        }

        // Anchored on the IST calendar date; day_of_month is clamped to short
        // months (31 -> Feb 28/29) instead of overflowing into the next one.
        const nextDue = firstRecurringDueDate({ frequency, day_of_month }, istDateStr());
        // Monthly items without a day anchor on their first due date, so a
        // start on the 31st never gets stuck on the 28th after February.
        const anchorDay = monthlyAnchorDay({ frequency, day_of_month }, nextDue);

        const result = await pool.query(
            `INSERT INTO recurring_transactions
        (user_id, category_id, type, amount, description, notes, frequency, day_of_month, next_due_date)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
            [req.user.id, category_id || null, type, amount, description, notes || null, frequency, anchorDay, nextDue]
        );
        res.status(201).json({ recurring: result.rows[0] });
    } catch (err) {
        console.error('[Recurring]', err.message);
        res.status(500).json({ error: 'Server error.' });
    }
});

router.patch('/:id/toggle', async (req, res) => {
    try {
        const result = await pool.query(
            `UPDATE recurring_transactions SET is_active = NOT is_active
       WHERE id=$1 AND user_id=$2 RETURNING *`,
            [req.params.id, req.user.id]
        );
        if (result.rows.length === 0) return res.status(404).json({ error: 'Not found.' });
        res.json({ recurring: result.rows[0] });
    } catch (err) {
        console.error('[Recurring]', err.message);
        res.status(500).json({ error: 'Server error.' });
    }
});

router.delete('/:id', async (req, res) => {
    try {
        const result = await pool.query(
            'DELETE FROM recurring_transactions WHERE id=$1 AND user_id=$2 RETURNING id',
            [req.params.id, req.user.id]
        );
        if (result.rows.length === 0) return res.status(404).json({ error: 'Not found.' });
        res.json({ message: 'Deleted.' });
    } catch (err) {
        console.error('[Recurring]', err.message);
        res.status(500).json({ error: 'Server error.' });
    }
});

router.put('/:id', async (req, res) => {
    try {
        const { type, amount, description, frequency, day_of_month, category_id } = req.body;
        if (!type || !amount || !description || !frequency)
            return res.status(400).json({ error: 'Type, amount, description and frequency are required.' });
        if (!isValidTransactionType(type))
            return res.status(400).json({ error: "Type must be 'income' or 'expense'." });
        if (!isPositiveNumber(amount))
            return res.status(400).json({ error: 'Amount must be a positive number.' });
        if (!isValidRecurringFrequency(frequency))
            return res.status(400).json({ error: "Frequency must be 'daily', 'weekly', or 'monthly'." });
        if (day_of_month != null && day_of_month !== '' && !validDay(day_of_month))
            return res.status(400).json({ error: 'Day of month must be a whole number from 1 to 31.' });
        if (category_id) {
            const { rows: categoryCheck } = await pool.query(
                `SELECT id FROM categories WHERE id = $1 AND (user_id = $2 OR user_id IS NULL)`,
                [category_id, req.user.id]
            );
            if (!categoryCheck.length)
                return res.status(400).json({ error: 'Invalid category_id.' });
        }

        const { rows: oldRows } = await pool.query(
            'SELECT amount FROM recurring_transactions WHERE id=$1 AND user_id=$2',
            [req.params.id, req.user.id]
        );

        // A monthly item with the day cleared keeps its next due date's day as
        // the anchor (see monthlyAnchorDay), so it can't start drifting.
        const result = await pool.query(
            `UPDATE recurring_transactions
             SET type=$1, amount=$2, description=$3, frequency=$4,
                 day_of_month=COALESCE($5::int, CASE WHEN $4 = 'monthly' THEN EXTRACT(DAY FROM next_due_date)::int END),
                 category_id=$6
             WHERE id=$7 AND user_id=$8 RETURNING *`,
            [type, amount, description, frequency, validDay(day_of_month), category_id || null, req.params.id, req.user.id]
        );
        if (result.rows.length === 0)
            return res.status(404).json({ error: 'Not found.' });

        const updated = result.rows[0];
        res.json({ recurring: updated });

        const oldAmount = parseFloat(oldRows[0]?.amount || 0);
        const newAmount = parseFloat(amount);
        if (oldRows.length && Math.abs(oldAmount - newAmount) > 1) {
            setImmediate(async () => {
                try {
                    const alertKey = `bill_changed:${updated.id}:${istDateStr().slice(0, 7)}`;
                    const diff = newAmount - oldAmount;
                    await notifyOnce(req.user.id, alertKey, {
                        title: 'Recurring Bill Updated 📝',
                        body: `Your "${description}" bill ${diff > 0 ? 'went up' : 'went down'} from ₹${oldAmount.toLocaleString('en-IN')} to ₹${newAmount.toLocaleString('en-IN')}. Good to keep track of these! 😊`,
                        data: { type: 'bill_changed', id: String(updated.id) },
                    });
                } catch { }
            });
        }
    } catch (err) {
        console.error('[Recurring]', err.message);
        res.status(500).json({ error: 'Server error.' });
    }
});

router.post('/process', async (req, res) => {
    try {
        const today = istDateStr();
        const due = await pool.query(
            `SELECT * FROM recurring_transactions WHERE user_id=$1 AND is_active=true AND next_due_date <= $2`,
            [req.user.id, today]
        );

        // Each row is claimed (guarded UPDATE) and posted in one transaction,
        // shared with the midnight cron, so two tabs or the cron racing this
        // request can't post the same occurrence twice. A bad row is logged
        // and counted in `failed`; the rest still post.
        const { processed, skipped, failed, created } = await postDueRecurring(pool, due.rows);
        res.json({ processed, created, skipped, failed });
    } catch (err) {
        console.error('[Recurring]', err.message);
        res.status(500).json({ error: 'Server error.' });
    }
});

module.exports = router;