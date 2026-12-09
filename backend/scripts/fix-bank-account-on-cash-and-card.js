// One-off repair: take cash, wallet and credit-card spending off bank accounts.
//
// Until the "Paid from" fix, the add-transaction form put EVERY new
// transaction on the user's default (or first) bank account, whatever the
// payment method. Bank balances count every transaction with an account_id
// (routes/accounts.js), so cash spending lowered the default bank's balance
// and card purchases were counted against the bank as well as the card. Now
// only UPI, debit card, net banking and income carry an account. This script
// clears account_id on the past expenses that never should have had one.
//
// Run from backend/, pointed at PRODUCTION via DATABASE_URL (e.g. from a
// Render shell). The local DB is not prod.
//
//   1. Dry run:  node scripts/fix-bank-account-on-cash-and-card.js
//      It lists every row it would change. Check the list for rent,
//      subscriptions and anything that really left the bank.
//   2. Re-run with "--exclude=<id,id,...>" to keep those on the bank (keep the
//      quotes: PowerShell splits on commas without them).
//   3. Apply: add --apply with the same flags.
//
// Other flags: --user <uuid> (one user only), --json (JSON on stdout).
//
// Rows changed (everything else is left alone):
//   - type = 'expense' with account_id set, and
//   - off the bank by the app's shared rule (src/utils/offBankSpend.js):
//     credit_card_id is set, or payment_method is Cash, Wallet or Credit Card,
//     except a 'Cash' nobody chose (SMS and statement imports, app-posted rows)
//   - NOT a 'Cash' row that looks like a recurring posting from before rows
//     carried recurring_id (matched as repair-recurring-anchors.js does)
//   - NOT a transfer or card-bill-payment leg (transfer_group_id, or tagged
//     transfer / credit_card_payment): those name their account on purpose
//   - NOT a goal contribution or personal-loan leg: those move money between
//     the user's own pots, where the account can be deliberate
// Income is never touched (the form always sent income without a payment
// method, so the server stored 'Cash' -- the account there is real).
//
// --apply runs ONE DB transaction and rolls back unless every UPDATE hits
// exactly the planned rows. Idempotent: changed rows no longer have an
// account_id, so a re-run finds nothing.

const { offBankSpendSQL } = require('../src/utils/offBankSpend');
const { UNLINKED_POSTING_MATCH_SQL } = require('./repair-recurring-anchors');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const CANDIDATES_SQL = `
    SELECT t.id, t.user_id, t.amount, t.payment_method, t.credit_card_id, t.account_id,
           to_char(t.date, 'YYYY-MM-DD') AS date, t.description,
           a.name AS account_name, u.email
    FROM transactions t
    JOIN bank_accounts a ON a.id = t.account_id
    LEFT JOIN users u ON u.id = t.user_id
    WHERE t.type = 'expense'
      AND t.account_id IS NOT NULL
      AND ${offBankSpendSQL('t')}
      AND NOT (t.credit_card_id IS NULL
               AND t.payment_method IS NOT DISTINCT FROM 'Cash'
               AND EXISTS (
                   SELECT 1 FROM recurring_transactions r
                   WHERE r.user_id = t.user_id AND t.date <= r.next_due_date
                     AND ${UNLINKED_POSTING_MATCH_SQL}))
      AND t.transfer_group_id IS NULL
      AND NOT (COALESCE(t.tags, '{}') && ARRAY['transfer','credit_card_payment']::text[])
      AND t.goal_id IS NULL
      AND t.personal_loan_id IS NULL
      AND ($1::uuid IS NULL OR t.user_id = $1)
    ORDER BY t.user_id, t.account_id, t.date`;

const round2 = (x) => Math.round(x * 100) / 100;
const inr = (n) => '₹' + Math.round(n).toLocaleString('en-IN');
const inrExact = (n) => '₹' + Number(n).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

function parseArgs(argv) {
    const opts = { apply: false, json: false, user: null, exclude: new Set() };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--apply') opts.apply = true;
        else if (a === '--json') opts.json = true;
        else if (a === '--user') {
            opts.user = argv[++i];
            if (!UUID_RE.test(opts.user || '')) throw new Error('--user needs a user id (uuid)');
        } else if (a === '--exclude' || a.startsWith('--exclude=')) {
            const value = a === '--exclude' ? argv[++i] : a.slice('--exclude='.length);
            const ids = String(value || '').split(',').map(id => id.trim().toLowerCase()).filter(Boolean);
            if (!ids.length || !ids.every(id => UUID_RE.test(id))) throw new Error('--exclude needs transaction ids (uuid), comma separated');
            ids.forEach(id => opts.exclude.add(id));
        } else throw new Error(`Unknown flag: ${a}`);
    }
    return opts;
}

/** What would change: each row, totals by kind, and each account's balance increase. */
function buildPlan(rows) {
    const byKind = {};
    const byAccount = new Map();
    for (const r of rows) {
        const kind = r.credit_card_id != null || r.payment_method === 'Credit Card' ? 'Credit card' : r.payment_method;
        const amount = Number(r.amount) || 0;
        byKind[kind] = byKind[kind] || { count: 0, total: 0 };
        byKind[kind].count++;
        byKind[kind].total = round2(byKind[kind].total + amount);
        const k = `${r.user_id}:${r.account_id}`;
        const acc = byAccount.get(k) || { user_id: r.user_id, email: r.email || null, account_id: r.account_id, account_name: r.account_name, count: 0, increase: 0 };
        acc.count++;
        acc.increase = round2(acc.increase + amount);
        byAccount.set(k, acc);
    }
    return { ids: rows.map(r => r.id), rows, total: rows.length, byKind, accounts: [...byAccount.values()] };
}

function formatPlan(plan, { apply }) {
    const out = [];
    out.push(apply ? 'APPLYING.' : 'DRY RUN, nothing changed.');
    if (!plan.total) { out.push('No cash, wallet or card spending is on a bank account. Nothing to do.'); return out.join('\n'); }
    out.push(`Transactions to take off a bank account: ${plan.total}`);
    for (const [kind, v] of Object.entries(plan.byKind)) out.push(`  ${kind.padEnd(12)} ${String(v.count).padStart(5)}   ${inr(v.total)}`);
    out.push('Balances that go up (this spending no longer counts against them):');
    for (const a of plan.accounts) out.push(`  ${(a.email || a.user_id)} · ${a.account_name}: +${inr(a.increase)} (${a.count} transactions)`);
    out.push('Every row that changes (date | amount | method | description | account | id):');
    for (const r of plan.rows) {
        out.push(`  ${r.date} | ${inrExact(r.amount)} | ${r.payment_method || '-'} | ${JSON.stringify(r.description || '')} | ${r.account_name} (${r.email || r.user_id}) | ${r.id}`);
    }
    out.push('Check the list for rent, subscriptions and anything that really left the bank; keep those with --exclude=<id,id,...>.');
    if (!apply) out.push('Run again with --apply to make these changes.');
    return out.join('\n');
}

async function applyPlan(pool, plan) {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const res = await client.query(
            `UPDATE transactions SET account_id = NULL, updated_at = NOW()
             WHERE id = ANY($1::uuid[]) AND account_id IS NOT NULL AND type = 'expense'`,
            [plan.ids]);
        if (res.rowCount !== plan.ids.length) {
            await client.query('ROLLBACK');
            throw new Error(`Expected to update ${plan.ids.length} rows but would update ${res.rowCount}. Rolled back, nothing changed.`);
        }
        await client.query('COMMIT');
        return res.rowCount;
    } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
    } finally {
        client.release();
    }
}

async function main(argv = process.argv.slice(2)) {
    const opts = parseArgs(argv);
    const pool = require('../src/db/pool');
    try {
        const { rows } = await pool.query(CANDIDATES_SQL, [opts.user]);
        const kept = rows.filter(r => opts.exclude.has(String(r.id)));
        const unknown = [...opts.exclude].filter(id => !kept.some(r => String(r.id) === id));
        if (unknown.length) {
            const message = `--exclude ids not in the list: ${unknown.join(', ')}`;
            if (opts.apply) throw new Error(`${message}. Nothing changed.`);
            console.error(message);
        }
        const plan = buildPlan(rows.filter(r => !opts.exclude.has(String(r.id))));
        if (opts.json) process.stdout.write(JSON.stringify({ apply: opts.apply, excluded: kept.map(r => r.id), ...plan }, null, 2) + '\n');
        else {
            console.log(formatPlan(plan, opts));
            if (kept.length) console.log(`Kept on the bank by --exclude: ${kept.length}`);
        }
        if (opts.apply && plan.total) {
            const n = await applyPlan(pool, plan);
            (opts.json ? console.error : console.log)(`Done: ${n} transactions taken off their bank account.`);
        }
    } finally {
        await pool.end?.();
    }
}

if (require.main === module) {
    main().catch(err => {
        console.error(err.message || err);
        process.exit(1);
    });
}

module.exports = { parseArgs, buildPlan, formatPlan, applyPlan, main, CANDIDATES_SQL };
